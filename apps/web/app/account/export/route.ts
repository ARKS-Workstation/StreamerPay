import { exportAccountRoute } from '../../../lib/own-data';

/** GET: the data of whoever is signed in, as a JSON file. */
export const GET = exportAccountRoute();
