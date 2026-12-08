/**
 * TLS to PostgreSQL (plan 3.6), the same in both drivers. DigitalOcean's managed clusters present
 * a certificate signed by the cluster's own CA, which App Platform binds as `${db.CA_CERT}`
 * (DATABASE_CA_CERT). With it, every connection verifies the server against that CA. Without it
 * (development, tests), the URL's sslmode applies with libpq's meaning: `require` encrypts without
 * verifying.
 *
 * The drivers disagree on their own: postgres.js follows libpq, while node-postgres (pg-boss)
 * reads sslmode=require as verify-full and lets the URL override its options, so a managed
 * cluster's URL alone makes pg-boss refuse the certificate.
 */

export interface VerifiedTls {
  ca: string;
  rejectUnauthorized: true;
}

/** The `ssl` option for postgres.js: verify against the CA when there is one. */
export function postgresSsl(ca: string | undefined): VerifiedTls | undefined {
  return ca ? { ca, rejectUnauthorized: true } : undefined;
}

/** Connection settings for node-postgres (pg-boss), with the sslmode taken out of the URL. */
export function pgConnection(
  databaseUrl: string,
  ca?: string,
): {
  connectionString: string;
  ssl?: false | VerifiedTls | { rejectUnauthorized: boolean };
} {
  const url = new URL(databaseUrl);
  const mode = url.searchParams.get('sslmode');
  url.searchParams.delete('sslmode');
  const connectionString = url.toString();
  if (ca) return { connectionString, ssl: { ca, rejectUnauthorized: true } };
  switch (mode) {
    case null:
    case 'disable':
      return { connectionString };
    case 'allow':
    case 'prefer':
    case 'require':
      return { connectionString, ssl: { rejectUnauthorized: false } };
    default:
      // verify-ca and verify-full without a CA: verify against the system's trusted roots.
      return { connectionString, ssl: { rejectUnauthorized: true } };
  }
}
