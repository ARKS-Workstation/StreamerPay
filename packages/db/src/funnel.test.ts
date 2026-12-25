import { randomUUID } from 'node:crypto';

import { deviceHash, newDeviceId, uuidv7 } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { checkStreamLink } from './creator-activation';
import { watchTwitchChannel } from './eventsub';
import { importLeads } from './leads';
import { addNotifySignup, confirmNotifySignup } from './notify';
import type { NotifyUncounted } from './schema/monitoring';
import { signInCreator } from './sign-in';
import { streamEnded, streamListed, twitchLiveStatus } from './streams';
import { agreeToTerms } from './terms';
import { atOnce, seedCreator, useMigratedDatabase } from './test-helpers';
import { recordVisit } from './visits';

const NOON = new Date('2026-12-24T12:00:00.000Z');
/** Minutes after noon. */
const at = (minutes: number) => new Date(NOON.getTime() + minutes * 60_000);

/** The stages of the funnel (plan 11.7), each put down by what brings it about, as the app role. */
describe('the funnel', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let made = 0;

  beforeAll(() => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(() => app.end({ timeout: 5 }));

  interface Streamer {
    creatorId: string;
    codeId: string;
  }
  const withCode = async (creatorId: string): Promise<Streamer> => {
    made += 1;
    const [code] = await db.sql<{ id: string }[]>`
      INSERT INTO creator_codes (code, creator_id, is_primary)
      VALUES (${`FUNNEL${made}`}, ${creatorId}, true) RETURNING id
    `;
    return { creatorId, codeId: code?.id ?? '' };
  };
  const streamer = async () =>
    withCode((await seedCreator(db.sql, `funnel_${(made += 1)}`)).creatorId);

  /** Somebody opens a streamer's link in a browser of their own. */
  const visited = ({ codeId }: Streamer, minute: number, isStreamer = false) =>
    recordVisit(
      app,
      {
        codeId,
        tag: null,
        gameSlug: null,
        at: at(minute),
        ip: null,
        deviceHash: deviceHash(newDeviceId()),
        browserFamily: 'chrome',
      },
      { isStreamer, ipHashes: [] },
      { knownBy: null, reload: false, windowSeconds: 1800 },
    );
  /** Somebody signs up for a game's launch through a streamer's code; gives how to confirm it. */
  const signedUp = async (codeId: string | null, uncounted: NotifyUncounted | null = null) => {
    made += 1;
    const confirmTokenHash = String(made).padStart(64, 'f');
    await addNotifySignup(
      app,
      { send: async () => 'job' },
      {
        id: uuidv7(),
        gameSlug: 'horror',
        email: `viewer_${made}@example.com`,
        codeId,
        confirmTokenHash,
        uncounted,
        consentVersion: 1,
        ip: null,
        requestId: 'request',
        now: NOON,
      },
    );
    return (minute: number) => confirmNotifySignup(app, confirmTokenHash, at(minute));
  };

  const stagesOf = async (...subjects: string[]) => {
    const rows = await db.sql<{ event: string; at: Date; source: string }[]>`
      SELECT event, occurred_at AS at, source FROM funnel_events
      WHERE subject_id = ANY (${subjects}) ORDER BY occurred_at, id
    `;
    return rows.map((row) => [row.event, row.source, (row.at.getTime() - NOON.getTime()) / 60_000]);
  };
  const LIVE = 'creator.link_live';

  describe('a streamer’s link is live (S3, P32)', () => {
    it('from the first time somebody else opens it, and once', async () => {
      const maya = await streamer();
      await visited(maya, 5, true);
      expect(await stagesOf(maya.creatorId)).toEqual([]);
      await visited(maya, 10);
      await visited(maya, 11);
      await (
        await signedUp(maya.codeId)
      )(12);
      expect(await stagesOf(maya.creatorId)).toEqual([[LIVE, 'visit_logger', 10]]);
    });

    it('or from the first confirmed sign-up that counts for them', async () => {
      const maya = await streamer();
      await signedUp(maya.codeId);
      await (
        await signedUp(maya.codeId, 'disposable')
      )(10);
      await (
        await signedUp(null)
      )(11);
      expect(await stagesOf(maya.creatorId)).toEqual([]);
      const confirm = await signedUp(maya.codeId);
      await confirm(20);
      await confirm(21);
      await visited(maya, 30);
      expect(await stagesOf(maya.creatorId)).toEqual([[LIVE, 'notify_confirm', 20]]);
    });

    it('and not while they are suspended, or once their account is closed', async () => {
      const [maya, alex, sam] = [await streamer(), await streamer(), await streamer()];
      const status = (who: Streamer, to: string) =>
        db.sql`UPDATE creators SET status = ${to} WHERE id = ${who.creatorId}`;
      await status(maya, 'suspended');
      await status(alex, 'closed');
      await status(sam, 'paused');
      for (const who of [maya, alex, sam]) await visited(who, 10);
      const ids = [maya.creatorId, alex.creatorId];
      expect(await stagesOf(...ids)).toEqual([]);
      expect(await stagesOf(sam.creatorId)).toEqual([[LIVE, 'visit_logger', 10]]);
      await status(maya, 'active');
      await visited(maya, 40);
      expect(await stagesOf(...ids)).toEqual([[LIVE, 'visit_logger', 40]]);
    });

    it('once, when the first two come at the same moment', async () => {
      const maya = await streamer();
      const confirm = await signedUp(maya.codeId);
      await atOnce(db.sql, (tx) => tx`LOCK TABLE funnel_events IN ACCESS EXCLUSIVE MODE`, [
        () => visited(maya, 10),
        () => visited(maya, 10),
        () => confirm(10).then(() => true),
      ]);
      expect(await stagesOf(maya.creatorId)).toEqual([[LIVE, expect.any(String), 10]]);
      const [log] = await db.sql`
        SELECT count(*)::int AS visits FROM visits WHERE code_id = ${maya.codeId}
      `;
      expect(log).toEqual({ visits: 2 });
    });
  });

  it('has every stage there is so far, from a file of leads to somebody’s recruit', async () => {
    // A lead from the file presses the button in the first email, signs in, and gets a code.
    const email = 'jo@example.com';
    await importLeads(
      app,
      [
        {
          email,
          emailNormalized: email,
          name: 'Jo',
          formDate: null,
          channelUrlHint: null,
          mxOk: true,
        },
      ],
      { id: randomUUID(), actor: 'system:leads-import', file: 'leads.csv', now: at(0) },
    );
    const [lead] = await db.sql<{ id: string }[]>`SELECT id FROM leads WHERE email = ${email}`;
    const leadId = lead?.id ?? '';
    const [first] = await db.sql<{ id: string }[]>`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                            sent_at)
      VALUES (${email}, ${leadId}, 'sequence', 1, 'lead.e1', ${`sequence:${leadId}:1`}, ${at(5)})
      RETURNING id
    `;
    const channel = { platformChannelId: '4711', displayName: 'Jo', name: 'jo_plays' };
    const signedIn = await signInCreator(app, {
      provider: 'twitch',
      subject: '4711',
      email,
      scopes: ['user:read:email'],
      channel: { platform: 'twitch', ...channel },
      lead: { leadId, messageId: first?.id ?? '' },
      inviterId: null,
      signupsOpen: true,
      now: at(10),
    });
    expect(await stagesOf(leadId, signedIn.creatorId)).toEqual([
      ['lead.imported', 'csv_import', 0],
      ['lead.engaged', 'oauth_callback', 10],
      ['creator.code_issued', 'sign_up', 10],
    ]);

    // Jo has agreed to the terms, and so has a friend who signed up through Jo's invite. A viewer
    // comes through the friend's link during a stream of our game.
    const { userId } = signedIn;
    await agreeToTerms(app, { userId, document: 'creator', version: '1.0', now: at(12) });
    const friend = await withCode(
      await db.sql.begin(async (tx) => {
        const { creatorId } = await seedCreator(tx, 'jos_friend');
        await tx`
          INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
          VALUES (${creatorId}, ${signedIn.creatorId}, 'invite_link')
        `;
        return creatorId;
      }),
    );
    const twitchUserId = '4712';
    await app.begin((tx) =>
      watchTwitchChannel(tx, { creatorId: friend.creatorId, twitchUserId, now: at(20) }),
    );
    const stream = { id: 'friends-stream', startedAt: at(30) };
    const match = { game: 'horror', reasons: [{ by: 'category' as const, game: 'horror' }] };
    const seen = { title: 'Night one', match, at: at(30) };
    await streamListed(app, { twitchUserId, stream, seen, now: at(31) });
    await visited(friend, 45);
    const known = await twitchLiveStatus(app, twitchUserId);
    if (!known) throw new Error('the channel is not watched');
    await streamEnded(app, { twitchUserId, streamId: stream.id, at: at(90), known, others: [] });
    const [row] = await db.sql<{ id: string }[]>`SELECT id FROM streams`;
    expect(await checkStreamLink(app, { streamId: row?.id ?? '', now: at(91) })).toEqual({
      working: true,
      activated: true,
    });
    expect(await stagesOf(friend.creatorId)).toEqual([
      [LIVE, 'visit_logger', 45],
      ['creator.activated', 'activation_check', 45],
    ]);
    expect((await stagesOf(signedIn.creatorId)).at(-1)).toEqual([
      'referral.first_recruit_activated',
      'activation_check',
      45,
    ]);
  });
});
