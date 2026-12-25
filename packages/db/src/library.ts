import type postgres from 'postgres';

import type { ActiveDevice } from './activation';
import { byStoreOrder, type GamePicture } from './games';
import { LICENCE_ORDER, type LicenceKind } from './licences';
import type { OrderStatus } from './order-state';
import { followsChannel } from './perks';
import { mayFollow, type ReleaseChannel, type ReleasePlatform } from './releases';

/** The copy of a game that somebody has: one they bought, one of those that we ended, or a free one. */
export type Copy = 'bought' | 'ended' | 'free';

/**
 * The copy of the game that goes by `slug` that a person has now, or null.
 *
 * - `bought`: they paid for it, so they cannot buy it again (plan 6.1 step 3, AT-27), not while a
 *   dispute has it on hold either (Buyer Terms 17.3). A refunded one is gone: they can.
 * - `ended`: they bought it, and we ended its licence for good (Game Licence 14). While we have their
 *   money its order stands, so they can buy no other one. A founder can give them this one back.
 * - `free`: a creator's, a playtester's or a review copy. It stands in nobody's way to buying the
 *   game: every streamer has one (9.2), and 6.2 has them pay the full price.
 */
export async function copyOf(
  sql: postgres.Sql | postgres.TransactionSql,
  userId: string,
  slug: string,
): Promise<Copy | null> {
  const copies = await sql<{ copy: Copy }[]>`
    SELECT CASE WHEN e.kind <> 'purchase' THEN 'free'
                WHEN e.status = 'revoked' THEN 'ended' ELSE 'bought' END AS copy
    FROM entitlements e JOIN games g ON g.id = e.game_id LEFT JOIN orders o ON o.id = e.order_id
    WHERE e.user_id = ${userId} AND g.slug = ${slug}
      AND (e.status = 'active'
           OR (e.status = 'suspended' AND e.kind = 'purchase')
           OR (e.stopped = 'ended' AND o.status IN ('paid', 'partially_refunded', 'disputed')
               AND o.given_back_at IS NULL))
  `;
  const has = (one: Copy) => copies.some(({ copy }) => copy === one);
  return (['bought', 'ended', 'free'] as const).find(has) ?? null;
}

/** A build that somebody can download with a copy they have. */
export interface LibraryBuild {
  platform: ReleasePlatform;
  channel: ReleaseChannel;
  version: string;
  sizeBytes: number;
}

/** What came with a payment (plan 6.5). */
export interface BoughtCopy {
  /** `entitlements.id`, which `giveDownload` is asked with. */
  licenceId: string;
  /** The newest build for each system the game runs on. */
  builds: LibraryBuild[];
  /**
   * That the buyer gave up their right to withdraw for the download, and has not begun it: it ends
   * the right (`content/legal/withdrawal.md` 5.6, 5.7).
   */
  endsWithdrawal: boolean;
}

/** The copy that came with an order; null while there is none to download. */
export async function boughtCopy(sql: postgres.Sql, orderId: string): Promise<BoughtCopy | null> {
  const [copy] = await sql<{ licenceId: string; kind: LicenceKind; endsWithdrawal: boolean }[]>`
    SELECT e.id AS "licenceId", e.kind,
           o.withdrawal_consent_at IS NOT NULL AND NOT EXISTS (
             SELECT FROM downloads d WHERE d.entitlement_id = e.id) AS "endsWithdrawal"
    FROM entitlements e JOIN orders o ON o.id = e.order_id
    WHERE e.order_id = ${orderId} AND e.status = 'active'
  `;
  if (!copy) return null;
  const { licenceId, kind, endsWithdrawal } = copy;
  return { licenceId, endsWithdrawal, builds: await buildsFor(sql, licenceId, kind) };
}

/** The builds of a licence's game that a licence of its kind gets, the stable ones first. */
async function buildsFor(
  sql: postgres.Sql,
  licenceId: string,
  kind: LicenceKind,
): Promise<LibraryBuild[]> {
  const builds = await newestBuilds(sql, sql`e.id = ${licenceId}`);
  return builds
    .filter(({ channel }) => mayFollow(kind, channel))
    .map(({ slug: _slug, sizeBytes, ...build }) => ({ ...build, sizeBytes: Number(sizeBytes) }));
}

/** The newest published build of each game, channel and system that these licences are for. */
const newestBuilds = (sql: postgres.Sql, whose: postgres.PendingQuery<postgres.Row[]>) => sql<
  (Omit<LibraryBuild, 'sizeBytes'> & { slug: string; sizeBytes: string })[]
>`
  SELECT DISTINCT ON (g.slug, r.channel, r.platform)
         g.slug, r.platform, r.channel, r.version, r.size_bytes::text AS "sizeBytes"
  FROM entitlements e JOIN games g ON g.id = e.game_id JOIN releases r ON r.game_id = g.id
  WHERE ${whose} AND r.published_at IS NOT NULL
  ORDER BY g.slug, r.channel DESC, r.platform DESC, r.manifest_seq DESC
`;

/** A game in somebody's library (plan 6.5, design 7.2 Library item), with every copy they have. */
export interface LibraryGame {
  slug: string;
  title: string;
  capsule: GamePicture | null;
  /**
   * `ready`: it can be downloaded and played. `on_hold`: its payment is in dispute. `paused`: by a
   * founder, who has written to them about it (Game Licence 14.4). The rest of them
   * bought it, and it is gone: `refunded`, `dispute_lost`, or `ended` by us (Game Licence 14).
   */
  state: 'ready' | 'on_hold' | 'paused' | 'refunded' | 'dispute_lost' | 'ended';
  /** The kind of copy that an activation takes, of those they have. */
  kind: LicenceKind;
  /** What they can download, and with which licence. */
  builds: (LibraryBuild & { licenceId: string })[];
  /** The devices on any of their copies, the one seen last first. */
  devices: ActiveDevice[];
  /** How many of them are on the copy that an activation takes. */
  placesTaken: number;
  /** As `BoughtCopy.endsWithdrawal`. */
  endsWithdrawal: boolean;
  /** When the playtest ends that they are in, and their copy for it. */
  playtestEndsAt: Date | null;
  /** What they paid for; null when they have it for free. */
  order: { id: string; paidAt: Date } | null;
  /** When it was gone; null too for one that we ended and whose money came back on another day. */
  endedAt: Date | null;
}

/** Everything somebody has, in the order of the store; what is gone comes after it. */
export async function libraryOf(sql: postgres.Sql, userId: string): Promise<LibraryGame[]> {
  const theirs = sql`e.user_id = ${userId} AND e.status <> 'revoked'`;
  const [copies, builds, devices] = await Promise.all([
    sql<CopyRow[]>`
      SELECT e.id AS "licenceId", e.kind, e.status, e.stopped, e.revoked_at AS "endedAt",
             g.slug, g.title, g.playtest_ends_at AS "playtestEndsAt",
             (SELECT json_build_object('file', m.file, 'alt', m.alt) FROM game_media m
              WHERE m.game_id = g.id AND m.kind = 'capsule') AS capsule,
             o.id AS "orderId", o.status AS "orderStatus", o.paid_at AS "paidAt",
             -- Decided, and on its way: the game goes as the refund is approved.
             EXISTS (SELECT FROM refunds r WHERE r.order_id = o.id AND r.second_payment_id IS NULL
               AND r.status = 'pending') AS refunding,
             o.withdrawal_consent_at IS NOT NULL AND NOT EXISTS (
               SELECT FROM downloads d WHERE d.entitlement_id = e.id) AS "endsWithdrawal"
      FROM entitlements e JOIN games g ON g.id = e.game_id LEFT JOIN orders o ON o.id = e.order_id
      WHERE e.user_id = ${userId} AND (e.status <> 'revoked' OR e.kind = 'purchase')
      ORDER BY e.created_at DESC, e.id DESC
    `,
    newestBuilds(sql, theirs),
    sql<(ActiveDevice & { licenceId: string })[]>`
      SELECT d.id, d.device_name AS name, d.platform, d.last_seen AS "lastSeenAt",
             d.entitlement_id AS "licenceId"
      FROM devices d JOIN entitlements e ON e.id = d.entitlement_id
      WHERE ${theirs} AND d.removed_at IS NULL
      ORDER BY d.last_seen DESC, d.id
    `,
  ]);
  // Early builds are for the few who asked for them, so only their game's copies are looked at.
  const early = new Set<string>();
  const hasEarly = new Set(builds.flatMap((one) => (one.channel === 'early' ? [one.slug] : [])));
  for (const { licenceId, kind, status, slug } of copies) {
    if (status !== 'active' || !hasEarly.has(slug)) continue;
    if (await followsChannel(sql, { entitlementId: licenceId, kind }, 'early')) {
      early.add(licenceId);
    }
  }
  const gets = ({ licenceId, kind }: CopyRow, channel: ReleaseChannel) =>
    channel === 'early' ? early.has(licenceId) : mayFollow(kind, channel);
  return [...new Set(copies.map(({ slug }) => slug))]
    .map((slug) =>
      libraryGame(
        copies.filter((copy) => copy.slug === slug),
        builds,
        devices,
        gets,
      ),
    )
    .sort((a, b) => Number(isGone(a)) - Number(isGone(b)) || byStoreOrder(a, b));
}

interface CopyRow {
  licenceId: string;
  kind: LicenceKind;
  status: 'active' | 'suspended' | 'revoked';
  /** What a founder did to it (`licence-cases.ts`). */
  stopped: 'paused' | 'ended' | null;
  endedAt: Date | null;
  slug: string;
  title: string;
  playtestEndsAt: Date | null;
  capsule: GamePicture | null;
  orderId: string | null;
  orderStatus: OrderStatus | null;
  refunding: boolean;
  paidAt: Date | null;
  endsWithdrawal: boolean;
}

/** Whether they do not have the game any more. One on hold or paused may come back. */
export const isGone = ({ state }: Pick<LibraryGame, 'state'>): boolean =>
  state === 'refunded' || state === 'dispute_lost' || state === 'ended';

/** One game from the copies of it, the newest first. */
function libraryGame(
  copies: CopyRow[],
  builds: Awaited<ReturnType<typeof newestBuilds>>,
  devices: readonly (ActiveDevice & { licenceId: string })[],
  /** Whether a copy gets the builds of a channel. */
  gets: (copy: CopyRow, channel: ReleaseChannel) => boolean,
): LibraryGame {
  const active = copies
    .filter(({ status }) => status === 'active')
    .sort((a, b) => LICENCE_ORDER.indexOf(a.kind) - LICENCE_ORDER.indexOf(b.kind));
  // Copies that do not work any more matter only to somebody who has no other.
  const [copy] = [...active, ...copies.filter(({ status }) => status === 'suspended'), ...copies];
  if (!copy) throw new Error('a game without a copy');
  const bought = copies.find(({ kind, status }) => kind === 'purchase' && status !== 'revoked');
  const paid = bought ?? (copy.kind === 'purchase' ? copy : null);
  /** With the one they paid for, where it does: its first download ends the right to withdraw. */
  const giver = (channel: ReleaseChannel) =>
    [...active]
      .sort((a, b) => Number(b.kind === 'purchase') - Number(a.kind === 'purchase'))
      .find((one) => gets(one, channel));
  const { slug, title, capsule, licenceId, kind } = copy;
  const state = stateOf(copy);
  const gone = copy.status === 'revoked';
  const mine = new Set(copies.map((one) => one.licenceId));
  const theirDevices = devices.filter((device) => mine.has(device.licenceId));
  return {
    slug,
    title,
    capsule,
    kind,
    state,
    builds: builds.flatMap(({ slug: of, sizeBytes, ...build }) => {
      const from = of === slug ? giver(build.channel) : undefined;
      return from ? [{ ...build, sizeBytes: Number(sizeBytes), licenceId: from.licenceId }] : [];
    }),
    devices: theirDevices.map(({ licenceId: _of, ...device }) => device),
    placesTaken: theirDevices.filter((device) => device.licenceId === licenceId).length,
    endsWithdrawal: bought?.status === 'active' && bought.endsWithdrawal,
    playtestEndsAt: active.find((one) => one.kind === 'playtest')?.playtestEndsAt ?? null,
    order: paid?.orderId && paid.paidAt ? { id: paid.orderId, paidAt: paid.paidAt } : null,
    endedAt: gone && !(copy.stopped === 'ended' && state !== 'ended') ? copy.endedAt : null,
  };
}

function stateOf({ status, stopped, orderStatus, refunding }: CopyRow): LibraryGame['state'] {
  if (status === 'active') return 'ready';
  // A founder's pause outlasts whatever becomes of the payment, and their email says why.
  if (status === 'suspended') return stopped === 'paused' ? 'paused' : 'on_hold';
  if (refunding) return 'refunded';
  return orderStatus === 'refunded' || orderStatus === 'dispute_lost' ? orderStatus : 'ended';
}
