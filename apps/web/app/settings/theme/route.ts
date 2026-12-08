import { themeCookie, THEMES } from '@sp/ui/theme';

import { cookieSettingHandler } from '../../../lib/settings';

/** POST `theme` (dark, light or system) and `returnTo`: the theme setting (design 12.3). */
export const POST = cookieSettingHandler({
  field: 'theme',
  values: THEMES,
  cookie: themeCookie,
  refusal: 'Choose dark, light or system.',
});
