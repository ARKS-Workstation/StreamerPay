import { CREATOR_COPIES_FOR, terms } from '@sp/config';
import { canonicalEmail, isEmailSyntaxOk, isUuid, normalizeEmail, uuidv7 } from '@sp/domain';
import type postgres from 'postgres';

import { withAudit, writeAudit } from './audit';
import { PLAYTEST_INVITE_STEP } from './playtest-mail';

/**
 * Free copies of the games (plan 4.1 entitlements, 8.3, 9.2, T36, P14): licences without an order.
 *
 * - A creator of the full tier gets a `creator` copy of every game, and keeps it until their account
 *   is closed (`CREATOR_COPIES_FOR`).
 * - While a game's playtest runs, every full-tier creator with a verified channel has a `playtest`
 *   copy of it. It ends with the playtest, or when the creator is no longer one of those.
 * - A founder gives `review` copies, one by one, to whoever they like.
 *
 * Nobody hands out the first two: they follow from what we know of a creator. A worker brings them in
 * line every few minutes (`syncFreeCopies`), and whoever has just joined need not wait for it
 * (`giveFreeCopies`).
 */
type Sql = postgres.Sql | postgres.TransactionSql;

/** The kinds that follow from the rules. */
export type RuledCopy = 'creator' | 'playtest';

/** How many copies of each kind were given, or ended. */
export type CopyCounts = Record<RuledCopy, number>;

/**
 * A creator `c` whose account works (Creator Terms 1.7, 5.1): a channel is proved and the terms are
 * agreed to. Someone who only signed in with Google has neither, and gets no games for it.
 */
const accountWorks = (sql: Sql) => sql`
  c.status IN ('active', 'paused')
  AND EXISTS (SELECT FROM channels ch WHERE ch.creator_id = c.id)
  AND EXISTS (
    SELECT FROM terms_acceptances t WHERE t.user_id = c.user_id AND t.document = 'creator')
`;

/** A creator `c` who gets playtest builds (plan 9.2, P14). The table insists on it as well (0072). */
const getsPlaytests = (sql: Sql) => sql`${accountWorks(sql)} AND c.tier = 'full'`;

/** A game `g` whose playtest runs. */
const inPlaytest = (sql: Sql, now: Date) => sql`
  g.status = 'playtest' AND g.playtest_ends_at > ${now}
`;

/** A creator `c` who gets a creator copy of every game. Whoever has one keeps it. */
const getsCreatorCopies = (sql: Sql, who: typeof CREATOR_COPIES_FOR) =>
  who === 'full_tier' ? sql`${accountWorks(sql)} AND c.tier = 'full'` : accountWorks(sql);

const count = (rows: readonly { kind: RuledCopy }[]): CopyCounts => ({
  creator: rows.filter(({ kind }) => kind === 'creator').length,
  playtest: rows.filter(({ kind }) => kind === 'playtest').length,
});

/**
 * That a creator `c` has a copy `e` of a game `g` of which `counts` is true, on this account or on one
 * that they closed.
 *
 * The two are looked for apart: joined by OR, no index helps, and every creator is compared with
 * every copy of the game.
 */
const hasCopy = (sql: Sql, counts: postgres.PendingQuery<postgres.Row[]>) => sql`(
  EXISTS (
    SELECT FROM entitlements e WHERE e.user_id = c.user_id AND e.game_id = g.id AND ${counts})
  OR EXISTS (
    SELECT FROM creator_closures x JOIN entitlements e ON e.user_id = x.closed_user_id
    WHERE x.creator_id = c.id AND e.game_id = g.id AND ${counts}))
`;

/**
 * That a creator `c` had a creator copy of a game `g` before. A copy that ended with their account does
 * not count once they are back (Creator Terms 30.7), unless a founder had paused it or ended it: nobody
 * undoes that by leaving for a day.
 */
const hadCreatorCopy = (sql: Sql) =>
  hasCopy(
    sql,
    sql`e.kind = 'creator' AND (e.stopped IS NOT NULL OR NOT EXISTS (
      SELECT FROM creator_closures back
      WHERE back.creator_id = c.id AND e.revoked_at BETWEEN back.closed_at AND back.reopened_at))`,
  );

/** That they have a playtest copy of it, or had one that a founder paused or ended. */
const hasPlaytestCopy = (sql: Sql) =>
  hasCopy(sql, sql`e.kind = 'playtest' AND (e.status <> 'revoked' OR e.stopped IS NOT NULL)`);

/**
 * Gives every copy that the rules say someone should have and has not, or only `userId`'s. A creator
 * copy is given once: one that ended, say for breaking the Game Licence, does not come back by
 * itself. `creatorCopies` is another answer to the owners' question, for a test.
 */
export async function giveFreeCopies(
  sql: Sql,
  now: Date,
  userId: string | null = null,
  creatorCopies: typeof CREATOR_COPIES_FOR = CREATOR_COPIES_FOR,
): Promise<CopyCounts> {
  const whose = userId === null ? sql`` : sql`AND c.user_id = ${userId}`;
  const creators = await sql<{ kind: RuledCopy }[]>`
    INSERT INTO entitlements (user_id, game_id, kind, created_at)
    SELECT c.user_id, g.id, 'creator', ${now}
    FROM creators c CROSS JOIN games g
    WHERE ${getsCreatorCopies(sql, creatorCopies)} ${whose} AND g.status <> 'retired'
      AND NOT ${hadCreatorCopy(sql)}
    ORDER BY c.user_id, g.id
    FOR SHARE OF c
    ON CONFLICT (user_id, game_id, kind) WHERE kind <> 'purchase' AND status <> 'revoked'
      DO NOTHING
    RETURNING kind
  `;
  const playtesters = await sql<{ kind: RuledCopy }[]>`
    INSERT INTO entitlements (user_id, game_id, kind, created_at)
    SELECT c.user_id, g.id, 'playtest', ${now}
    FROM creators c CROSS JOIN games g
    WHERE ${getsPlaytests(sql)} ${whose} AND ${inPlaytest(sql, now)}
      AND NOT ${hasPlaytestCopy(sql)}
    ORDER BY c.user_id, g.id
    FOR SHARE OF c
    ON CONFLICT (user_id, game_id, kind) WHERE kind <> 'purchase' AND status <> 'revoked'
      DO NOTHING
    RETURNING kind
  `;
  return count([...creators, ...playtesters]);
}

/**
 * Ends every copy whose reason is gone: creator copies when the account closes, and playtest copies
 * with the playtest, or with the tier. A game that is online hears it at its next request.
 */
export async function endFreeCopies(sql: Sql, now: Date): Promise<CopyCounts> {
  // Held in the order in which an approval holds a person's copies (`activation.ts`).
  const ended = await sql<{ kind: RuledCopy }[]>`
    WITH over AS (
      SELECT e.id FROM entitlements e
      WHERE e.status <> 'revoked' AND e.kind IN ('creator', 'playtest')
        AND NOT EXISTS (
          SELECT FROM creators c JOIN games g ON g.id = e.game_id
          WHERE c.user_id = e.user_id
            AND CASE e.kind WHEN 'creator' THEN c.status <> 'closed'
                            ELSE ${getsPlaytests(sql)} AND ${inPlaytest(sql, now)} END)
      ORDER BY e.id
      FOR NO KEY UPDATE OF e
    )
    UPDATE entitlements e SET status = 'revoked', revoked_at = GREATEST(${now}, e.created_at)
    FROM over WHERE e.id = over.id
    RETURNING e.kind
  `;
  return count(ended);
}

export interface FreeCopyRun {
  /** The games whose playtest came to its end. */
  playtestsEnded: string[];
  given: CopyCounts;
  ended: CopyCounts;
}

/** Brings all free copies in line with the rules, after ending the playtests that are due. */
export async function syncFreeCopies(sql: postgres.Sql, now: Date): Promise<FreeCopyRun> {
  const playtestsEnded = await sql.begin(async (tx) => {
    const due = await tx<{ slug: string; endsAt: Date }[]>`
      UPDATE games g SET status = 'announced'
      WHERE status = 'playtest' AND playtest_ends_at <= ${now}
      RETURNING slug, playtest_ends_at AS "endsAt"
    `;
    for (const { slug, endsAt } of due) {
      const playtestEndsAt = endsAt.toISOString();
      await writeAudit(
        tx,
        {
          actor: 'system:free-copies',
          action: 'game.end_playtest',
          entity: `game:${slug}`,
          before: { status: 'playtest', playtestEndsAt },
          after: { status: 'announced', playtestEndsAt },
        },
        now,
      );
    }
    return due.map(({ slug }) => slug);
  });
  const ended = await endFreeCopies(sql, now);
  return { playtestsEnded, ended, given: await giveFreeCopies(sql, now) };
}

export type FreeCopyProblem =
  | 'unknown_game'
  | 'after_launch'
  | 'in_past'
  | 'too_far'
  | 'unchanged'
  | 'not_running'
  | 'told'
  | 'no_build'
  | 'no_wording'
  | 'email'
  | 'has_one'
  | 'unknown_copy'
  | 'ended'
  | 'in_use';

/** Why a founder's change was not made, in words for the page. */
export class FreeCopyError extends Error {
  constructor(
    readonly code: FreeCopyProblem,
    message: string,
  ) {
    super(message);
    this.name = 'FreeCopyError';
  }
}

/** The founder who makes a change, and why, for the audit log. */
export interface FounderChange {
  founderId: string;
  reason: string;
  now: Date;
}

/** A playtest runs for 2 to 4 weeks before a launch (T36). This only catches a mistyped date. */
export const PLAYTEST_MAX_DAYS = 90;

/**
 * Opens a game's playtest until `endsAt`, or moves the end of one that runs, and gives the copies at
 * once. Only before launch: a game on sale has players who paid for it. Nobody is told of a playtest
 * that opens before a founder says so (`tellOfPlaytest`); who was told then hears of a new end.
 */
export async function openPlaytest(
  sql: postgres.Sql,
  { game: slug, endsAt }: { game: string; endsAt: Date },
  { founderId, reason, now }: FounderChange,
): Promise<{ given: number }> {
  if (endsAt <= now) throw new FreeCopyError('in_past', 'That time has passed.');
  if (endsAt.getTime() - now.getTime() > PLAYTEST_MAX_DAYS * 86_400_000) {
    throw new FreeCopyError('too_far', `A playtest runs for ${PLAYTEST_MAX_DAYS} days at most.`);
  }
  const entry = {
    actor: `founder:${founderId}`,
    action: 'game.open_playtest',
    entity: `game:${slug}`,
    reason,
    now,
  };
  return withAudit(sql, entry, async (tx) => {
    const game = await holdGame(tx, slug);
    if (game.status !== 'announced' && game.status !== 'playtest') {
      throw new FreeCopyError('after_launch', `${game.title} is out, so it has no playtest.`);
    }
    if (game.status === 'playtest' && game.playtestEndsAt?.getTime() === endsAt.getTime()) {
      throw new FreeCopyError('unchanged', 'It ends then already.');
    }
    await tx`
      UPDATE games
      SET status = 'playtest', playtest_ends_at = ${endsAt},
          playtest_told_at = CASE status WHEN 'playtest' THEN playtest_told_at END
      WHERE slug = ${slug}
    `;
    const { playtest } = await giveFreeCopies(tx, now);
    return {
      before: gameState(game),
      after: { status: 'playtest', playtestEndsAt: endsAt.toISOString() },
      result: { given: playtest },
    };
  });
}

/**
 * Has us tell people that a game's playtest is open (plan 11.2 E3, T36): creators who have a copy, now
 * or later, and leads whose E3 it is. The worker does it from here (`playtest-mail.ts`). Only once
 * there is something to download, and approved words to say it with.
 */
export async function tellOfPlaytest(
  sql: postgres.Sql,
  slug: string,
  { founderId, reason, now }: FounderChange,
): Promise<void> {
  const entry = {
    actor: `founder:${founderId}`,
    action: 'game.tell_playtest',
    entity: `game:${slug}`,
    reason,
    now,
  };
  await withAudit(sql, entry, async (tx) => {
    const game = await holdGame(tx, slug);
    if (game.status !== 'playtest' || !game.playtestEndsAt || game.playtestEndsAt <= now) {
      throw new FreeCopyError('not_running', `${game.title} has no playtest now.`);
    }
    if (game.playtestToldAt) {
      throw new FreeCopyError('told', 'People hear of this playtest already.');
    }
    const { build, wording } = await playtestReadiness(tx, slug, now);
    if (!build) {
      throw new FreeCopyError('no_build', 'Publish a build to its playtest channel first.');
    }
    if (!wording) {
      throw new FreeCopyError('no_wording', 'Approve the wording of the invitation first.');
    }
    await tx`UPDATE games SET playtest_told_at = ${now} WHERE slug = ${slug}`;
    return {
      before: { toldAt: null },
      after: { toldAt: now.toISOString(), playtestEndsAt: game.playtestEndsAt.toISOString() },
      result: undefined,
    };
  });
}

/** What telling people of a playtest needs. */
export interface PlaytestReadiness {
  /** The players of its channel have a build, with a manifest that their game still takes. */
  build: boolean;
  /** A founder approved words for the invitation. */
  wording: boolean;
}

export async function playtestReadiness(
  sql: Sql,
  slug: string,
  now: Date,
): Promise<PlaytestReadiness> {
  const [ready] = await sql<PlaytestReadiness[]>`
    SELECT EXISTS (SELECT FROM releases r JOIN games g ON g.id = r.game_id
                   WHERE g.slug = ${slug} AND r.channel = 'playtest'
                     AND r.published_at IS NOT NULL
                     AND (convert_from(r.manifest, 'UTF8')::jsonb ->> 'expires_at')::timestamptz
                         > ${now}) AS build,
           EXISTS (SELECT FROM message_variants
                   WHERE step = ${PLAYTEST_INVITE_STEP} AND status = 'approved') AS wording
  `;
  return ready ?? { build: false, wording: false };
}

/** Ends a game's playtest now, and every playtest copy of it. */
export async function endPlaytest(
  sql: postgres.Sql,
  slug: string,
  { founderId, reason, now }: FounderChange,
): Promise<{ ended: number }> {
  const entry = {
    actor: `founder:${founderId}`,
    action: 'game.end_playtest',
    entity: `game:${slug}`,
    reason,
    now,
  };
  return withAudit(sql, entry, async (tx) => {
    const game = await holdGame(tx, slug);
    if (game.status !== 'playtest') {
      throw new FreeCopyError('not_running', `${game.title} has no playtest now.`);
    }
    await tx`UPDATE games SET status = 'announced', playtest_ends_at = ${now} WHERE slug = ${slug}`;
    const { playtest } = await endFreeCopies(tx, now);
    return {
      before: gameState(game),
      after: { status: 'announced', playtestEndsAt: now.toISOString() },
      result: { ended: playtest },
    };
  });
}

interface HeldGame {
  id: string;
  title: string;
  status: 'announced' | 'playtest' | 'on_sale' | 'retired';
  playtestEndsAt: Date | null;
  playtestToldAt: Date | null;
}

async function holdGame(tx: postgres.TransactionSql, slug: string): Promise<HeldGame> {
  const [game] = await tx<HeldGame[]>`
    SELECT id, title, status, playtest_ends_at AS "playtestEndsAt",
           playtest_told_at AS "playtestToldAt"
    FROM games WHERE slug = ${slug}
    FOR NO KEY UPDATE
  `;
  if (!game) throw new FreeCopyError('unknown_game', 'There is no such game.');
  return game;
}

const gameState = ({ status, playtestEndsAt }: HeldGame) => ({
  status,
  playtestEndsAt: playtestEndsAt?.toISOString() ?? null,
});

/** What a founder has just given. */
export interface GivenCopy {
  id: string;
  /** The address of the account that has it now. */
  email: string;
  /** Nobody had an account with this address, so one was made: it waits for them to sign in. */
  newAccount: boolean;
}

/**
 * Gives someone a review copy of a game (plan 6.2), by their address. A copy belongs to an account,
 * and whoever proves the address when signing in has the account.
 */
export async function giveReviewCopy(
  sql: postgres.Sql,
  input: { email: string; game: string },
  { founderId, reason, now }: FounderChange,
): Promise<GivenCopy> {
  if (!isEmailSyntaxOk(input.email.trim())) {
    throw new FreeCopyError('email', 'That is not an email address.');
  }
  const email = canonicalEmail(input.email);
  const normalized = normalizeEmail(email);
  const id = uuidv7();
  const entry = {
    actor: `founder:${founderId}`,
    action: 'review_copy.give',
    entity: `entitlement:${id}`,
    reason,
    now,
  };
  return withAudit(sql, entry, async (tx) => {
    const [game] = await tx<{ id: string; title: string }[]>`
      SELECT id, title FROM games WHERE slug = ${input.game} AND status <> 'retired'
    `;
    if (!game) throw new FreeCopyError('unknown_game', 'There is no such game.');
    const made = await tx`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${normalized})
      ON CONFLICT (email_normalized) WHERE deleted_at IS NULL DO NOTHING
      RETURNING id
    `;
    const [person] = await tx<{ id: string; email: string }[]>`
      SELECT id, email FROM users WHERE email_normalized = ${normalized} AND deleted_at IS NULL
      FOR KEY SHARE
    `;
    if (!person) throw new Error('the account could not be made');
    const given = await tx`
      INSERT INTO entitlements (id, user_id, game_id, kind, created_at)
      VALUES (${id}, ${person.id}, ${game.id}, 'review', ${now})
      ON CONFLICT (user_id, game_id, kind) WHERE kind <> 'purchase' AND status <> 'revoked'
        DO NOTHING
      RETURNING id
    `;
    if (given.length === 0) {
      throw new FreeCopyError('has_one', `They have a review copy of ${game.title} already.`);
    }
    const newAccount = made.length === 1;
    // The log is kept for good, so it names the account and not the address.
    return {
      before: null,
      after: { kind: 'review', game: input.game, userId: person.id, newAccount },
      result: { id, email: person.email, newAccount },
    };
  });
}

/**
 * Takes back a review copy that nobody has used yet: a mistyped address, or the wrong game. One that
 * is in use ends only the way section 14 of the Game Licence says, with a reason and time to answer.
 */
export async function takeBackReviewCopy(
  sql: postgres.Sql,
  id: string,
  { founderId, reason, now }: FounderChange,
): Promise<void> {
  const entry = {
    actor: `founder:${founderId}`,
    action: 'review_copy.take_back',
    entity: `entitlement:${id}`,
    reason,
    now,
  };
  if (!isUuid(id)) throw new FreeCopyError('unknown_copy', 'There is no such review copy.');
  await withAudit(sql, entry, async (tx) => {
    // An approval at the same moment holds the copy too: it came first and is seen, or waits.
    const [copy] = await tx<{ status: 'active' | 'suspended' | 'revoked'; createdAt: Date }[]>`
      SELECT status, created_at AS "createdAt" FROM entitlements
      WHERE id = ${id} AND kind = 'review'
      FOR NO KEY UPDATE
    `;
    if (!copy) throw new FreeCopyError('unknown_copy', 'There is no such review copy.');
    if (copy.status === 'revoked') {
      throw new FreeCopyError('ended', 'This copy has been taken back already.');
    }
    const [use] = await tx<{ used: boolean }[]>`SELECT ${wasUsed(tx, tx`${id}::uuid`)} AS used`;
    if (use?.used !== false) {
      throw new FreeCopyError(
        'in_use',
        'Someone has activated this copy, so it ends only as section 14 of the Game Licence says.',
      );
    }
    await tx`
      UPDATE entitlements SET status = 'revoked', revoked_at = GREATEST(${now}, created_at)
      WHERE id = ${id}
    `;
    return {
      before: { status: copy.status },
      after: { status: 'revoked' },
      result: undefined,
    };
  });
}

/** Whether a copy was ever activated. Its device may have moved to another copy since. */
const wasUsed = (sql: Sql, copyId: postgres.PendingQuery<postgres.Row[]>) => sql`
  (EXISTS (SELECT FROM devices d WHERE d.entitlement_id = ${copyId})
   OR EXISTS (SELECT FROM licence_tokens t WHERE t.entitlement_id = ${copyId}))
`;

/** A game with its free copies that count now. */
export interface GameCopies {
  slug: string;
  title: string;
  status: Exclude<HeldGame['status'], 'retired'>;
  /** When its playtest ends, or when the last one did. */
  playtestEndsAt: Date | null;
  /** Since when we tell people of that playtest; null while we don't. */
  playtestToldAt: Date | null;
  creator: number;
  playtest: number;
  review: number;
}

/** Every game that is not retired, in the order of the terms. */
export async function listGameCopies(sql: Sql): Promise<GameCopies[]> {
  return sql<GameCopies[]>`
    SELECT g.slug, g.title, g.status, g.playtest_ends_at AS "playtestEndsAt",
           g.playtest_told_at AS "playtestToldAt",
           (count(e.id) FILTER (WHERE e.kind = 'creator'))::int AS creator,
           (count(e.id) FILTER (WHERE e.kind = 'playtest'))::int AS playtest,
           (count(e.id) FILTER (WHERE e.kind = 'review'))::int AS review
    FROM games g
    LEFT JOIN entitlements e
      ON e.game_id = g.id AND e.kind <> 'purchase' AND e.status <> 'revoked'
    WHERE g.status <> 'retired'
    GROUP BY g.id
    ORDER BY array_position(${terms.games.map(({ slug }) => slug)}::text[], g.slug), g.slug
  `;
}

/** How many creators get a playtest copy when a playtest opens. */
export async function countPlaytesters(sql: Sql): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM creators c WHERE ${getsPlaytests(sql)}
  `;
  return row?.count ?? 0;
}

export interface ReviewCopy {
  id: string;
  /** Null when the account is gone, with its address. */
  email: string | null;
  /** The game's title. */
  game: string;
  givenAt: Date;
  /** Who gave it, and why, from the audit log. */
  givenBy: string | null;
  reason: string | null;
  endedAt: Date | null;
  /** Someone activated it, so it cannot be taken back. */
  used: boolean;
  /** How many devices hold one of its places now. */
  devices: number;
}

/** The review copies, the newest first. */
export async function listReviewCopies(sql: Sql, limit = 200): Promise<ReviewCopy[]> {
  return sql<ReviewCopy[]>`
    SELECT e.id, u.email, g.title AS game, e.created_at AS "givenAt", f.email AS "givenBy",
           a.reason, e.revoked_at AS "endedAt", ${wasUsed(sql, sql`e.id`)} AS used,
           (SELECT count(*)::int FROM devices d
            WHERE d.entitlement_id = e.id AND d.removed_at IS NULL) AS devices
    FROM entitlements e
    JOIN users u ON u.id = e.user_id
    JOIN games g ON g.id = e.game_id
    LEFT JOIN audit_log a
      ON a.entity = 'entitlement:' || e.id::text AND a.action = 'review_copy.give'
    LEFT JOIN users f ON 'founder:' || f.id::text = a.actor
    WHERE e.kind = 'review'
    ORDER BY e.created_at DESC, e.id DESC
    LIMIT ${limit}
  `;
}
