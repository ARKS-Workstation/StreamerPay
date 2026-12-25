import { reconciliationRoutes } from '../../../../../lib/reconciliation';

/** The ledger of some days as a CSV file for the accountant (plan 5.7); audited. */
export const POST = (request: Request): Promise<Response> => reconciliationRoutes().export(request);
