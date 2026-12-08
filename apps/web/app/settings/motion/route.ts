import { motionCookie, MOTION_SETTINGS } from '@sp/ui/motion-setting';

import { cookieSettingHandler } from '../../../lib/settings';

/** POST `motion` (system, reduce or full) and `returnTo`: the motion setting (design 6.4). */
export const POST = cookieSettingHandler({
  field: 'motion',
  values: MOTION_SETTINGS,
  cookie: motionCookie,
  refusal: 'Choose system, reduce or full.',
});
