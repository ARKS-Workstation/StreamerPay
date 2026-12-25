import { sendPolicy } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  creatorMail,
  pauseCreatorMail,
  pauseForCreator,
  saveCreatorMailChoice,
} from './creator-mail';
import { recipientState, unsubscribeAddress } from './suppressions';
import { useMigratedDatabase } from './test-helpers';

/** A creator's email choices and pause (plan 9.4, T32) on a real database, as the app. */
describe('a creator’s email choices', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  const NOW = new Date('2027-01-10T12:00:00Z');
  const later = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
  let n = 0;

  beforeAll(() => {
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  async function creator(
    email = `maya.${n + 1}@gmail.com`,
    key = `maya${n + 1}@gmail.com`,
  ): Promise<{ id: string; email: string }> {
    n += 1;
    const [user] = await app<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${key}) RETURNING id
    `;
    const [row] = await app<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${user?.id ?? ''}, ${`mail_${n}`})
      RETURNING id
    `;
    return { id: row?.id ?? '', email };
  }
  const pauses = async (id: string) =>
    (
      await db.sql<{ at: Date; source: string }[]>`
        SELECT occurred_at AS at, source FROM funnel_events
        WHERE subject_id = ${id} AND event = 'creator.paused' ORDER BY occurred_at
      `
    ).map(({ at, source }) => [at.toISOString(), source]);

  it('changes one kind at a time, and unsubscribing turns them all off', async () => {
    const maya = await creator();
    expect(await creatorMail(app, maya.id, NOW)).toEqual({
      email: maya.email,
      suppression: null,
      preferences: { lead_mail: null, nudges: null, recaps: null },
      pausedUntil: null,
    });
    await saveCreatorMailChoice(app, maya.id, 'nudges', false, NOW);
    await saveCreatorMailChoice(app, maya.id, 'recaps', false, NOW);
    await saveCreatorMailChoice(app, maya.id, 'recaps', true, NOW);
    expect((await creatorMail(app, maya.id, NOW)).preferences).toEqual({
      lead_mail: null,
      nudges: false,
      recaps: true,
    });
    const other = await creator();
    expect((await creatorMail(app, other.id, NOW)).preferences.nudges).toBeNull();

    await unsubscribeAddress(app, maya.email, { source: 'one_click', now: NOW });
    expect(await creatorMail(app, maya.id, NOW)).toMatchObject({
      suppression: 'unsubscribe',
      preferences: { lead_mail: false, nudges: false, recaps: false },
    });
    // One turned back on here goes again, as from the page behind the unsubscribe link.
    await saveCreatorMailChoice(app, maya.id, 'nudges', true, NOW);
    expect(sendPolicy('nudge', await recipientState(app, maya.email, NOW))).toEqual({ send: true });
    expect(sendPolicy('recap', await recipientState(app, maya.email, NOW)).send).toBe(false);
  });

  it('pauses for 30 days, for this creator, until the day itself (AT-44)', async () => {
    const maya = await creator();
    const other = await creator();
    await pauseCreatorMail(app, maya.id, true, NOW);
    expect((await creatorMail(app, maya.id, NOW)).pausedUntil).toEqual(later(30));

    const decided = async (email: string, at: Date) =>
      sendPolicy('nudge', await recipientState(app, email, at));
    // By any spelling of the address, as every rule about an address.
    for (const email of [maya.email, maya.email.replace('@', '+tips@')]) {
      expect(await decided(email, later(29))).toEqual({ send: false, reason: 'paused' });
    }
    // And for one who is known by their tag, since somebody else has the address without it.
    const kim = await creator('kim+tips@tags.test', 'kim+tips@tags.test');
    await pauseCreatorMail(app, kim.id, true, NOW);
    expect(await decided(kim.email, later(29))).toEqual({ send: false, reason: 'paused' });
    expect(await decided(other.email, NOW)).toEqual({ send: true });
    expect(await decided(maya.email, later(30))).toEqual({ send: true });
    expect((await creatorMail(app, maya.id, later(30))).pausedUntil).toBeNull();
  });

  it('counts a pause once, when it begins, and ends it on request', async () => {
    const maya = await creator();
    await pauseCreatorMail(app, maya.id, true, NOW);
    await pauseCreatorMail(app, maya.id, true, later(1));
    expect((await creatorMail(app, maya.id, later(1))).pausedUntil).toEqual(later(31));
    expect(await pauses(maya.id)).toEqual([[NOW.toISOString(), 'dashboard']]);

    await pauseCreatorMail(app, maya.id, false, later(2));
    expect((await creatorMail(app, maya.id, later(2))).pausedUntil).toBeNull();
    expect((await recipientState(app, maya.email, later(2))).paused).toBe(false);
    await pauseCreatorMail(app, maya.id, true, later(3));
    expect(await pauses(maya.id)).toHaveLength(2);
    await expect(
      pauseCreatorMail(app, '00000000-0000-7000-8000-000000000000', true, NOW),
    ).rejects.toThrow('no such creator');
  });

  it('is paused by a founder for them, once, and logged without their address', async () => {
    const maya = await creator();
    const [ada] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('ada@group.test', 'ada@group.test')
      RETURNING id
    `;
    const press = (paused: boolean, days: number) =>
      pauseForCreator(app, {
        ...{ creatorId: maya.id, founderId: ada?.id ?? '', paused, now: later(days) },
        reason: 'They asked in a reply',
      });
    expect(await press(true, 0)).toEqual(later(30));
    // The second of two founders: nothing changes, so nothing is written.
    expect(await press(true, 1)).toEqual(later(30));
    expect((await recipientState(app, maya.email, later(29))).paused).toBe(true);
    expect(await press(false, 2)).toBeNull();
    expect(await press(false, 3)).toBeNull();
    expect((await creatorMail(app, maya.id, later(3))).pausedUntil).toBeNull();
    // One that is over is none, and another can begin.
    await press(true, 4);
    expect(await press(true, 40)).toEqual(later(70));
    expect((await pauses(maya.id)).map(([, source]) => source)).toEqual(Array(3).fill('console'));
    const log = await db.sql`
      SELECT actor, action, reason, before, after FROM audit_log
      WHERE entity = ${`creator:${maya.id}`} ORDER BY at
    `;
    expect(log.map(({ action }) => action)).toEqual([
      ...['creator.mail_pause', 'creator.mail_resume', 'creator.mail_pause', 'creator.mail_pause'],
    ]);
    expect(log[0]).toMatchObject({
      ...{ actor: `founder:${ada?.id ?? ''}`, reason: 'They asked in a reply' },
      ...{ before: { pausedUntil: null }, after: { pausedUntil: later(30).toISOString() } },
    });
    expect(JSON.stringify(log)).not.toContain('gmail');
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${maya.id}`;
    await expect(press(false, 41)).rejects.toMatchObject({ code: 'closed' });
  });
});
