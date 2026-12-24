import { terms } from '@sp/config';
import type { PreferenceCategory } from '@sp/domain';

const perDay = terms.recap_max_per_day;

/**
 * The kinds of email someone can turn off, named alike in the dashboard's Settings, on the page
 * behind the unsubscribe link (design 7.3) and in the Privacy Policy (17.1).
 */
export const EMAIL_SWITCHES: Readonly<Record<PreferenceCategory, { label: string; note: string }>> =
  {
    lead_mail: {
      label: 'News and invitations',
      note: 'Invitations, launch news and playtest builds.',
    },
    nudges: {
      label: 'Tips',
      note: `Link fixes, ideas and invite reminders. At most 1 every ${terms.nudge_min_gap_days} days.`,
    },
    recaps: {
      label: 'Recaps',
      note: `How a stream went, after it ends. At most ${perDay} a day.`,
    },
  };
