import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { closeAccount } from './closing';
import { saveDashboardSetting } from './dashboard-settings';
import { creatorMilestones, markMilestonesShown, type MilestoneName } from './milestones';
import { signInCreator, type PlatformSignIn } from './sign-in';
import { agreeToTerms } from './terms';
import { atOnce, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-03-03T09:00:00Z');
const day = (days: number) => new Date(NOW.getTime() + days * 86_400_000);

/** What a streamer has reached, as the app's role (plan 11.7; design 6.2, 7.2). */
describe('a streamer’s milestones', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let n = 0;
  let who: PlatformSignIn;
  let creatorId = '';
  let userId = '';

  beforeAll(() => {
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    n += 1;
    who = {
      ...{ provider: 'twitch', subject: `tw_${n}`, email: `maya${n}@stream.test`, scopes: [] },
      channel: {
        platform: 'twitch',
        platformChannelId: `tw_${n}`,
        displayName: `Maya${n}`,
        name: `maya${n}`,
      },
      ...{ lead: null, inviterId: null, signupsOpen: true, now: NOW },
    };
    ({ creatorId, userId } = await signInCreator(app, who));
    await agree(NOW);
  });
  const agree = (now: Date) =>
    agreeToTerms(app, { userId, document: 'creator', version: '1.0', now });
  const event = (name: string, at: Date) => app`
    INSERT INTO funnel_events (subject_id, event, occurred_at, source)
    VALUES (${creatorId}, ${name}, ${at}, 'test')
  `;
  const unlock = (at: Date) =>
    app`UPDATE creators SET invite_unlocked_at = ${at} WHERE id = ${creatorId}`;
  const reached = async () =>
    (await creatorMilestones(app, creatorId)).map(({ name, at, fresh }) => [name, at, fresh]);
  const fresh = async () =>
    (await creatorMilestones(app, creatorId)).filter((one) => one.fresh).map(({ name }) => name);

  it('begin with the code, which has no card', async () => {
    expect(await reached()).toEqual([['code', NOW, false]]);
  });

  it('are the stages that were recorded, and the invites, the latest first', async () => {
    await event('creator.link_live', day(1));
    await unlock(day(3));
    await event('creator.first_sale', day(2));
    await event('creator.first_sale_cleared', day(16));
    await event('creator.first_payout_paid', day(40));
    // Stages that are nobody's business but ours, and one that another streamer reached.
    await event('creator.activated', day(5));
    await app`
      INSERT INTO funnel_events (subject_id, event, occurred_at, source)
      VALUES (gen_random_uuid(), 'creator.first_sale', ${day(1)}, 'test')
    `;
    expect(await reached()).toEqual([
      ['first_payout', day(40), true],
      ['first_sale_cleared', day(16), true],
      ['invites', day(3), true],
      ['first_sale', day(2), true],
      ['link_live', day(1), true],
      ['code', NOW, false],
    ]);
  });

  it('have a card until it was seen, each of them for itself', async () => {
    await event('creator.link_live', day(1));
    await markMilestonesShown(app, creatorId, ['link_live', 'link_live'], day(1));
    expect(await fresh()).toEqual([]);
    await unlock(day(2));
    await event('creator.first_sale', day(0.5));
    // It happened before the last card was seen, and nobody has seen its own.
    expect(await fresh()).toEqual(['invites', 'first_sale']);
    await markMilestonesShown(app, creatorId, ['invites'], day(2));
    expect(await fresh()).toEqual(['first_sale']);
    await markMilestonesShown(app, creatorId, ['first_sale'], day(2));
    expect(await fresh()).toEqual([]);
    // All of them stay in the list.
    expect(await reached()).toHaveLength(4);
  });

  it('forget neither the other cards nor the settings when two tabs show one at once', async () => {
    await saveDashboardSetting(app, creatorId, 'shortcuts', false, NOW);
    for (const name of ['creator.link_live', 'creator.first_sale']) await event(name, day(1));
    const show = (name: MilestoneName) => () => markMilestonesShown(app, creatorId, [name], day(1));
    await atOnce(
      db.sql,
      (tx) => tx`SELECT 1 FROM dashboard_settings WHERE creator_id = ${creatorId} FOR UPDATE`,
      [show('link_live'), show('first_sale')],
    );
    expect(await fresh()).toEqual([]);
    const [row] = await db.sql`
      SELECT shortcuts, milestones_shown FROM dashboard_settings WHERE creator_id = ${creatorId}
    `;
    expect(row).toEqual({ shortcuts: false, milestones_shown: ['first_sale', 'link_live'] });
  });

  it('have no card while the account is suspended, and have it after that', async () => {
    await event('creator.link_live', day(1));
    await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${creatorId}`;
    expect(await fresh()).toEqual([]);
    await db.sql`UPDATE creators SET status = 'active' WHERE id = ${creatorId}`;
    expect(await fresh()).toEqual(['link_live']);
  });

  it('are no news to somebody who comes back to an account that they had closed', async () => {
    await event('creator.link_live', day(1));
    await markMilestonesShown(app, creatorId, ['link_live'], day(1));
    await closeAccount(app, { userId, scope: 'account', now: day(2) });
    ({ userId } = await signInCreator(app, { ...who, now: day(3) }));
    await agree(day(3));
    expect(await reached()).toEqual([
      ['link_live', day(1), false],
      ['code', NOW, false],
    ]);
    await unlock(day(4));
    expect(await fresh()).toEqual(['invites']);
  });
});
