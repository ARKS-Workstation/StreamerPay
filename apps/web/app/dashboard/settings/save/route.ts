import { saveSettingRoute } from '../../../../lib/dashboard-settings';

/** POST `{ setting, on }`: changes one of the signed-in creator's dashboard settings. */
export const POST = saveSettingRoute();
