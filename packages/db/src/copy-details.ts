import type postgres from 'postgres';

import type { EvidenceSection } from './queue-kinds';

/**
 * What we know about where a copy of a game runs, and how it crashed there (plan 6.6, 8.2): the
 * "crash logs and system details" that go along with a message or a request while its box is ticked.
 * Nothing is copied: it is read as a founder looks, so it goes when its own time is over.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** Reads the `crash-logs` bucket, for a service whose key can do that and no more. */
export interface CrashLogReader {
  /** The end of a log, as plain text; null when the file is not there. */
  readEnd(key: string): Promise<string | null>;
}

export interface CopyDetails {
  devices: {
    name: string;
    platform: 'windows' | 'macos';
    firstSeen: Date;
    lastSeen: Date;
    removedAt: Date | null;
  }[];
  /** The newest first; `total` counts those that are not here too. */
  crashes: {
    version: string;
    platform: 'windows' | 'macos';
    /** By the device's clock. */
    at: Date;
    /** Where its log is; null when the game sent none. */
    logKey: string | null;
  }[];
  total: number;
  /** The last version they downloaded. */
  downloaded: { version: string; at: Date } | null;
}

/** The devices and crashes a founder is shown; a request for more would only be longer. */
const DEVICES_SHOWN = 10;
const CRASHES_SHOWN = 3;

/** What was known by `until`, when its owner last let us look. */
export async function copyDetails(
  sql: Sql,
  entitlementId: string,
  until: Date,
): Promise<CopyDetails> {
  const [devices, crashes, [downloaded]] = await Promise.all([
    sql<CopyDetails['devices']>`
      SELECT device_name AS name, platform, first_seen AS "firstSeen", last_seen AS "lastSeen",
             removed_at AS "removedAt"
      FROM devices WHERE entitlement_id = ${entitlementId} AND first_seen <= ${until}
      ORDER BY removed_at IS NOT NULL, last_seen DESC, id LIMIT ${DEVICES_SHOWN}
    `,
    sql<(CopyDetails['crashes'][number] & { total: number })[]>`
      SELECT r.version, r.platform, r.occurred_at AS at, r.log_object_key AS "logKey",
             count(*) OVER ()::int AS total
      FROM crash_reports r
      WHERE r.created_at <= ${until} AND (r.game_id, r.install_id) IN (
        SELECT game_id, install_id FROM devices WHERE entitlement_id = ${entitlementId}
      )
      ORDER BY r.occurred_at DESC, r.id LIMIT ${CRASHES_SHOWN}
    `,
    sql<{ version: string; at: Date }[]>`
      SELECT r.version, d.created_at AS at FROM downloads d JOIN releases r ON r.id = d.release_id
      WHERE d.entitlement_id = ${entitlementId} AND d.created_at <= ${until}
      ORDER BY d.created_at DESC, d.id LIMIT 1
    `,
  ]);
  return {
    devices: [...devices],
    crashes: crashes.map(({ total: _, ...crash }) => crash),
    total: crashes[0]?.total ?? 0,
    downloaded: downloaded ?? null,
  };
}

const SYSTEMS = { windows: 'Windows', macos: 'macOS' } as const;

/** The same for a founder to read. `logs` is null on a service that has no key for the bucket. */
export async function copyDetailSections(
  { devices, crashes, total, downloaded }: CopyDetails,
  logs: CrashLogReader | null,
): Promise<EvidenceSection[]> {
  const text = async (key: string | null): Promise<string> => {
    if (!key) return 'The game sent no log with it.';
    if (!logs) return 'This server has no key for the crash logs (docs/secrets.md).';
    try {
      return (await logs.readEnd(key)) ?? 'The log is no longer there, or never arrived.';
    } catch {
      return 'The log could not be read just now. Open this item again to try once more.';
    }
  };
  return [
    {
      heading: 'System details',
      ...(devices.length === 0 ? { text: 'The game was never activated on a computer.' } : {}),
      rows: [
        ...devices.flatMap(({ name, platform, firstSeen, lastSeen, removedAt }) => [
          { label: 'Computer', value: { text: `${name}, ${SYSTEMS[platform]}` } },
          { label: 'Activated', value: { at: firstSeen.toISOString() } },
          {
            label: removedAt ? 'Removed' : 'Last online',
            value: { at: (removedAt ?? lastSeen).toISOString() },
          },
        ]),
        ...(downloaded
          ? [
              { label: 'Last downloaded', value: { text: `Version ${downloaded.version}` } },
              { label: 'On', value: { at: downloaded.at.toISOString() } },
            ]
          : []),
      ],
    },
    ...(crashes.length === 0
      ? [{ heading: 'Crash logs', text: 'The game has sent us no crash report.' }]
      : await Promise.all(
          crashes.map(async ({ version, platform, at, logKey }, index) => ({
            heading: `Crash log ${index + 1} of ${total}`,
            text: await text(logKey),
            rows: [
              { label: 'Crashed', value: { at: at.toISOString() } },
              { label: 'Version', value: { text: `${version}, ${SYSTEMS[platform]}` } },
            ],
          })),
        )),
  ];
}
