import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** What the UI checks' server (`scripts/e2e-server.ts`) leaves for the checks. */
export interface E2eState {
  /** Superuser URL of the server's throwaway database. */
  adminUrl: string;
  /** A founder (console owner) with no passkey yet. */
  founderUserId: string;
  /** A creator, handle `maya`. */
  creatorUserId: string;
}

/** The dev server's database login: throwaway, on a throwaway database. */
export const E2E_LOGIN = { user: 'sp_e2e_web', password: 'e2e' };

/** Where the server writes its state, per port, so a reused server is found again. */
export const e2eStatePath = (port: number): string =>
  join(tmpdir(), `streamerpay-e2e-${port}.json`);
