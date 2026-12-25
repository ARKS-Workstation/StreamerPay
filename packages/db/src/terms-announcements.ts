import { earliestTermsStart, type TermsRule } from '@sp/domain';
import type postgres from 'postgres';

import { withAudit } from './audit';
import type { FounderChange } from './free-copies';
import type { TransactionalQueue } from './messages';
import { tellCreator } from './notices';

/**
 * New versions of the Creator Terms (29.2 to 29.9). A founder announces one when its text is on the
 * site, and every creator who agreed to an earlier one hears of it once, by email and on their
 * dashboard, in the words the founder approved. The worker tells them, each in a transaction of
 * their own, so one who cannot be told keeps nobody else waiting.
 */

type Sql = postgres.Sql | postgres.TransactionSql;
type Fragment = postgres.PendingQuery<postgres.Row[]>;

/** Creators told in one run of the job, a minute's. */
export const TERMS_NOTICES_AT_ONCE = 100;

/**
 * Days after a version started in which somebody who was not told yet still is. Whoever comes back
 * later, such as with an account that was closed until then, is asked to agree at sign-in anyway.
 */
const LATE_DAYS = 7;

const DAY_MS = 86_400_000;

/** A creator (a row of `creators`, as `c`) who has to hear of a version that was announced `at`. */
const concerned = (sql: Sql, version: Fragment, at: Fragment) => sql`(
  c.status <> 'closed' AND EXISTS (
    SELECT FROM terms_acceptances t
    WHERE t.user_id = c.user_id AND t.document = 'creator' AND t.version <> ${version}
      AND t.accepted_at <= ${at}
  )
)`;

/** Whether that creator was told. */
const told = (sql: Sql, version: Fragment) => sql`EXISTS (
  SELECT FROM account_notices n WHERE n.creator_id = c.id AND n.key = 'terms:' || ${version}
)`;

/** How many creators would hear of a version if it were announced now. */
export async function termsAudience(sql: Sql, version: string, now: Date): Promise<number> {
  const [row] = await sql<{ creators: number }[]>`
    SELECT count(*)::int AS creators FROM creators c
    WHERE ${concerned(sql, sql`${version}`, sql`${now}::timestamptz`)}
  `;
  return row?.creators ?? 0;
}

export type TermsAnnouncementProblem = 'announced' | 'too_soon' | 'nobody';

/** Why a version was not announced. */
export class TermsAnnouncementError extends Error {
  constructor(
    readonly code: TermsAnnouncementProblem,
    message: string,
  ) {
    super(message);
    this.name = 'TermsAnnouncementError';
  }
}

export interface NewTerms {
  /** As the text on the site has it. */
  version: string;
  /** Its first day, in UTC (`2027-03-01`). */
  startsOn: string;
  rule: TermsRule;
  /** What everybody gets, word for word. */
  subject: string;
  body: string;
}

/**
 * Announces a version, once and for good, and says how many creators will hear of it. Nothing goes
 * out here: `tellAboutTerms` does that, from the next minute on.
 */
export async function announceTerms(
  sql: postgres.Sql,
  { version, startsOn, rule, subject, body }: NewTerms,
  { founderId, reason, now }: FounderChange,
): Promise<number> {
  const first = earliestTermsStart(rule, now);
  if (startsOn < first) {
    throw new TermsAnnouncementError(
      'too_soon',
      `The version starts too soon: announced today, it can start on ${first} at the earliest.`,
    );
  }
  const entity = `creator_terms:${version}`;
  const change = { actor: `founder:${founderId}`, action: 'terms.announce', entity, reason, now };
  return withAudit(sql, change, async (tx) => {
    const made = await tx`
      INSERT INTO terms_announcements (version, starts_on, rule, subject, body, announced_by,
                                       announced_at)
      VALUES (${version}, ${startsOn}, ${rule}, ${subject}, ${body}, ${founderId}, ${now})
      ON CONFLICT (version) DO NOTHING
    `;
    if (made.count === 0) {
      throw new TermsAnnouncementError('announced', 'This version has been announced already.');
    }
    const creators = await termsAudience(tx, version, now);
    if (creators === 0) {
      throw new TermsAnnouncementError(
        'nobody',
        'No creator has agreed to an earlier version, so there is nobody to tell.',
      );
    }
    return { before: null, after: { startsOn, rule, creators }, result: creators };
  });
}

export interface TermsAnnouncement extends NewTerms {
  announcedAt: Date;
  /** The address of the founder who did, while their account exists. */
  announcedBy: string | null;
  /** Creators who were told, and those who still have to be. */
  told: number;
  left: number;
}

/** The versions that were announced, the newest first. */
export async function termsAnnouncements(sql: Sql, limit = 20): Promise<TermsAnnouncement[]> {
  return sql<TermsAnnouncement[]>`
    SELECT a.version, a.starts_on::text AS "startsOn", a.rule, a.subject, a.body,
           a.announced_at AS "announcedAt",
           (SELECT u.email FROM users u WHERE u.id = a.announced_by AND u.deleted_at IS NULL)
             AS "announcedBy",
           (SELECT count(*)::int FROM account_notices n WHERE n.key = 'terms:' || a.version) AS told,
           (
             SELECT count(*)::int FROM creators c
             WHERE ${concerned(sql, sql`a.version`, sql`a.announced_at`)}
               AND NOT ${told(sql, sql`a.version`)}
           ) AS left
    FROM terms_announcements a ORDER BY a.announced_at DESC, a.version DESC LIMIT ${limit}
  `;
}

/**
 * Tells the next creators about the versions that were announced, and says how many heard. Telling
 * somebody twice does nothing (`tellCreator`), so two runs at once are no harm.
 */
export async function tellAboutTerms(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  { limit, requestId, now }: { limit: number; requestId: string; now: Date },
): Promise<number> {
  const since = new Date(now.getTime() - LATE_DAYS * DAY_MS).toISOString().slice(0, 10);
  const due = await sql<{ creatorId: string; version: string; subject: string; body: string }[]>`
    SELECT c.id AS "creatorId", a.version, a.subject, a.body
    FROM terms_announcements a JOIN creators c
      ON ${concerned(sql, sql`a.version`, sql`a.announced_at`)}
    WHERE a.starts_on >= ${since} AND NOT ${told(sql, sql`a.version`)}
    ORDER BY a.announced_at, a.version, c.id LIMIT ${limit}
  `;
  const errors: unknown[] = [];
  let heard = 0;
  for (const { creatorId, version, subject, body } of due) {
    try {
      const notice = { kind: 'terms' as const, subject, body };
      const key = `terms:${version}`;
      const listened = await sql.begin(async (tx) => {
        // They may have closed their account since the list was read.
        const [open] = await tx`
          SELECT 1 FROM creators WHERE id = ${creatorId} AND status <> 'closed' FOR NO KEY UPDATE
        `;
        if (!open) return false;
        return (await tellCreator(tx, queue, { creatorId, notice, key, requestId, now })).told;
      });
      if (listened) heard += 1;
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    const failed = `${errors.length} of ${due.length} creators were not told of new terms`;
    throw new AggregateError(errors, failed);
  }
  return heard;
}
