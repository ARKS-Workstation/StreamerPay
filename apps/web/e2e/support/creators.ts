import {
  addCreatorNote,
  agreeToTerms,
  endWarning,
  recordActivation,
  signInCreator,
  suspendCreator,
  warnCreator,
  type TransactionalQueue,
} from '@sp/db';
import type { Sql } from 'postgres';

import { accountNotices } from '../../lib/creator-notices';
import { e2eState, withAdmin } from './db';
import { OUR_SITE } from './server-env';

/** Nothing here sends mail: an email went when this says. */
const queue: TransactionalQueue = { send: () => Promise.resolve('job') };
const on = (day: string) => new Date(`2025-${day}T10:00:00Z`);

/** Somebody who signed up with Twitch on this day, and agreed to the terms. */
async function signedUp(
  sql: Sql,
  { login, name, subject, day }: { login: string; name: string; subject: string; day: string },
): Promise<string> {
  const now = on(day);
  const { userId, creatorId } = await signInCreator(sql, {
    provider: 'twitch',
    subject,
    email: `visual.${login}@example.test`,
    scopes: [],
    channel: { platform: 'twitch', platformChannelId: subject, displayName: name, name: login },
    lead: null,
    inviterId: null,
    signupsOpen: true,
    now,
  });
  await agreeToTerms(sql, { userId, document: 'creator', version: '1.0', now });
  await sql`UPDATE creators SET created_at = ${now} WHERE id = ${creatorId}`;
  await sql`UPDATE channels SET verified_at = ${now} WHERE creator_id = ${creatorId}`;
  await sql`UPDATE oauth_identities SET updated_at = ${now} WHERE user_id = ${userId}`;
  return creatorId;
}

/** Whatever waits to go out to them went on this day. */
const mailGoes = (sql: Sql, creatorId: string, day: string) => sql`
  UPDATE messages SET sent_at = ${on(day)}, created_at = ${on(day)}
  WHERE creator_id = ${creatorId} AND sent_at IS NULL
`;

/**
 * Two creators whose pages in the console have everything on them, on fixed days: the account of one
 * works, and a founder suspended the other's and did not finish the review in time. A third joined
 * two days ago, so that who invited them can still be corrected. Made once for each server; returns
 * their IDs.
 */
export async function creatorsWithHistory(): Promise<
  Record<'works' | 'suspended' | 'fresh', string>
> {
  const by = { founderId: e2eState().founderUserId, requestId: 'req_e2e' };
  const notices = (day: string) => accountNotices({ origin: OUR_SITE, now: on(day) });
  return withAdmin(async (sql) => {
    const kim = { login: 'kimplaysgames', name: 'KimPlaysGames', subject: '900000020' };
    const works = await signedUp(sql, { ...kim, day: '03-03' });
    const nour = { login: 'nourstreams', name: 'NourStreams', subject: '900000021' };
    const suspended = await signedUp(sql, { ...nour, day: '04-07' });
    const lea = { login: 'leaatnight', name: 'LeaAtNight', subject: '900000022' };
    const fresh = await signedUp(sql, { ...lea, day: '06-20' });
    await sql`UPDATE creators SET created_at = now() - interval '2 days' WHERE id = ${fresh}`;
    const [made] = await sql`SELECT 1 FROM creator_notes WHERE creator_id = ${works}`;
    if (made) return { works, suspended, fresh };

    await sql.begin(async (tx) => {
      // The database takes a referral only as an account is made, and says itself when that was.
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via, locked_at)
        VALUES (${suspended}, ${works}, 'invite_link', ${on('04-07')})
      `;
    });
    await sql.begin((tx) =>
      recordActivation(tx, { creatorId: works, at: on('04-20'), source: 'activation_check' }),
    );
    // What was asked of the first one is settled, and we wrote down what to know about them.
    const problem = 'Your video “Night shift, all endings” doesn’t say that it is an ad.';
    const caseId = await warnCreator(sql, queue, {
      ...{ ...by, creatorId: works, now: on('05-12') },
      ...{ problem, notice: notices('05-12').warned(problem) },
    });
    await mailGoes(sql, works, '05-12');
    await endWarning(sql, queue, {
      ...{ ...by, creatorId: works, now: on('05-14') },
      ...{ caseId, outcome: 'fixed', notice: notices('05-14').settled('fixed') },
    });
    await mailGoes(sql, works, '05-14');
    for (const [day, body] of [
      ['05-14', 'Kim put “ad” in every title now, also in the older ones.'],
      ['06-02', 'Met them at the fair in Malmö.\nThey want to be asked before the next playtest.'],
    ] as const) {
      await addCreatorNote(sql, { ...by, creatorId: works, body, now: on(day) });
    }

    const facts =
      'Twelve orders with their code in one night, all with cards from one bank. Eight were disputed.';
    await suspendCreator(sql, queue, {
      ...{ ...by, creatorId: suspended, now: on('06-16') },
      ...{ caseId: null, why: 'fraud', facts, withheld: false },
      notice: notices('06-16').suspended('fraud', facts),
    });
    await mailGoes(sql, suspended, '06-16');
    return { works, suspended, fresh };
  });
}
