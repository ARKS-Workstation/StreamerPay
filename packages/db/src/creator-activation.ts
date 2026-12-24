import { LINK_EVIDENCE } from '@sp/config';
import type postgres from 'postgres';

import { dueFollowups, putOffFollowup, takeFollowup } from './streams';

/**
 * When a streamer counts as active (plan 10.3, T37, P18): one of our games was played on their
 * channel, and somebody came through their link. A stream of ours is looked at once it has ended,
 * and for two hours after (`checkStreamLink`); a video of ours whenever a link under it is found to
 * sell for them (`recordLinkLook`).
 */

const MINUTE = 60_000;

/**
 * What proves that one of our games was played: its category, or the streamer's code in the title.
 * A title that names a game makes the stream one of ours to look at, and proves nothing.
 */
const PLAYED = ['category', 'code'];

/** While something is not proved, a stream is looked at again after this long. */
const LOOK_AGAIN_MINUTES = 30;

/** Visits are written down as they happen, and a slow database may take a moment. */
const WRITTEN_WITHIN_MINUTES = 2;

/** Streams in one run. */
const LOT = 500;

const plus = (at: Date, minutes: number): Date => new Date(at.getTime() + minutes * MINUTE);

/** When to look again at a stream that ended at `endedAt`; null once every visit that counts is in. */
export function nextStreamLook(endedAt: Date, now: Date): Date | null {
  const last = plus(endedAt, LINK_EVIDENCE.lateVisitHours * 60 + WRITTEN_WITHIN_MINUTES);
  if (now >= last) return null;
  const next = plus(now, LOOK_AGAIN_MINUTES);
  return next < last ? next : last;
}

/**
 * Puts down that a streamer is active since `at`, unless they were already, or are suspended or
 * have closed their account; `source` is what found it out. The first of somebody's recruits to
 * become active is a stage of their referrer's as well (11.7), unless the referral is void. In the
 * caller's transaction, which holds the streamer before anything of theirs, as a sign-in does.
 * Says whether they became active just now.
 */
export async function recordActivation(
  tx: postgres.TransactionSql,
  { creatorId, at, source }: { creatorId: string; at: Date; source: string },
): Promise<boolean> {
  const first = await tx`
    UPDATE creators SET activated_at = ${at}
    WHERE id = ${creatorId} AND activated_at IS NULL AND status IN ('active', 'paused')
  `;
  if (first.count === 0) return false;
  await tx`
    INSERT INTO funnel_events (subject_id, event, occurred_at, source)
    SELECT ${creatorId}::uuid, 'creator.activated', ${at}::timestamptz, ${source}
    UNION ALL
    SELECT r.referrer_creator_id, 'referral.first_recruit_activated', ${at}, ${source}
    FROM referrals r
    WHERE r.referred_creator_id = ${creatorId} AND NOT EXISTS (
      SELECT 1 FROM referral_voids v WHERE v.referred_creator_id = r.referred_creator_id
    )
    ON CONFLICT DO NOTHING
  `;
  return true;
}

/** What a look at a stream that has ended found. */
export interface StreamLook {
  /** Somebody came through the streamer's link. */
  working: boolean;
  /** This made the streamer active. */
  activated: boolean;
}

/**
 * Looks for proof that the streamer's link worked on a stream of theirs that has ended: a viewer's
 * visit with one of their codes, during the stream or up to two hours after, or a verified `!game`
 * or `!code` during it (9.8). Then `streams.link_status` is `ok`, and if one of our games was
 * played, they are active since both were so. While either is not proved, the stream is looked at
 * again until the two hours are over. Null when it is not due.
 */
export function checkStreamLink(
  sql: postgres.Sql,
  { streamId, now }: { streamId: string; now: Date },
): Promise<StreamLook | null> {
  return sql.begin(async (tx) => {
    const kind = 'activation_check';
    const stream = await takeFollowup(tx, { streamId, kind, now });
    if (!stream) return null;
    const { creatorId, endedAt } = stream;
    const lastVisit = plus(endedAt, LINK_EVIDENCE.lateVisitHours * 60);
    // Visits and hits are kept by the minute.
    const [proof] = await tx<{ cameAt: Date | null; playedAt: Date | null }[]>`
      SELECT (
        SELECT min(came.at) FROM creator_codes own CROSS JOIN LATERAL (
          SELECT v.occurred_at AS at FROM visits v
          WHERE v.code_id = own.id AND v.from_viewer
            AND v.occurred_at BETWEEN date_trunc('minute', s.started_at) AND ${lastVisit}
          UNION ALL
          SELECT h.minute FROM command_hits h
          WHERE h.code_id = own.id AND h.verified AND h.command IN ('game', 'code')
            AND h.minute BETWEEN date_trunc('minute', s.started_at) AND s.ended_at
        ) AS came WHERE own.creator_id = s.creator_id
      ) AS "cameAt", (
        SELECT min((reason->>'at')::timestamptz)
        FROM jsonb_array_elements(s.evidence->'seen') AS reason
        WHERE reason->>'by' = ANY (${PLAYED}) AND (reason->>'at')::timestamptz <= s.ended_at
      ) AS "playedAt"
      FROM streams s WHERE s.id = ${streamId}
    `;
    const { cameAt = null, playedAt = null } = proof ?? {};
    if (cameAt) await tx`UPDATE streams SET link_status = 'ok' WHERE id = ${streamId}`;
    if (cameAt && playedAt) {
      const at = cameAt > playedAt ? cameAt : playedAt;
      const activated = await recordActivation(tx, { creatorId, at, source: 'activation_check' });
      return { working: true, activated };
    }
    const dueAt = nextStreamLook(endedAt, now);
    if (dueAt) await putOffFollowup(tx, { streamId, kind, dueAt });
    return { working: cameAt !== null, activated: false };
  });
}

/** What a run did: how many streams it looked at, and what it found. */
export interface StreamLooks {
  looked: number;
  working: number;
  activated: number;
  /** Of the streams whose look failed. They are still due, and stopped no other. */
  failures: unknown[];
}

/** Looks at every stream of ours that is due by now (`checkStreamLink`), the longest due first. */
export async function checkEndedStreams(sql: postgres.Sql, now: Date): Promise<StreamLooks> {
  const looks: StreamLooks = { looked: 0, working: 0, activated: 0, failures: [] };
  for (const streamId of await dueFollowups(sql, { kind: 'activation_check', now, limit: LOT })) {
    try {
      const look = await checkStreamLink(sql, { streamId, now });
      if (!look) continue;
      looks.looked += 1;
      if (look.working) looks.working += 1;
      if (look.activated) looks.activated += 1;
    } catch (error) {
      looks.failures.push(error);
    }
  }
  return looks;
}
