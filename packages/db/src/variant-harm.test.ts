import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { decideQueueItem, liveEvidence, openQueueItems } from './founder-queue';
import { QUEUE_KINDS } from './queue-kinds';
import { approvedSequenceVariants } from './sequence';
import { seedCreator, someoneWaits, useMigratedDatabase } from './test-helpers';
import { reportHarmfulVariants } from './variant-harm';
import { approveVariant, getVariant, retireVariant } from './variants';

/** A wording that does harm goes to the founders (plan 11.6, P25), as the app's role. */
describe('the harm check', () => {
  const db = useMigratedDatabase();
  const NOW = new Date('2027-03-10T12:00:00Z');
  const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
  const LAST_WEEK = ago(7 * 24);
  let app: postgres.Sql;
  let founderId = '';
  let step = '';
  let n = 0;

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ({ userId: founderId } = await seedCreator(db.sql, 'ada'));
    await db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    n += 1;
    step = `step_${n}`;
    // What another test left approved is no part of this one.
    await db.sql`UPDATE message_variants SET status = 'retired' WHERE status = 'approved'`;
  });

  /** An approved wording with this subject line, of this test's step unless said otherwise. */
  const wording = async (subject: string, of = step): Promise<string> => {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
      VALUES (${of}, 1, ${subject}, 'Your code is inside.', 'First.\n\nSecond.') RETURNING id
    `;
    const id = row?.id ?? '';
    const read = { subject, preheader: 'Your code is inside.', body: 'First.\n\nSecond.' };
    await approveVariant(app, id, read, { founderId, signature: 'Ada', reason: 'Reads well' });
    return id;
  };
  /** Emails with a wording: how many, and after how many of them people left or paused. */
  const send = (
    id: string,
    sends: number,
    { left = 0, paused = 0, at = LAST_WEEK }: { left?: number; paused?: number; at?: Date } = {},
  ) =>
    db.sql`
      WITH people AS (
        INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok)
        SELECT address, address, gen_random_uuid(), true
        FROM (SELECT gen_random_uuid()::text || '@example.test' AS address
              FROM generate_series(1, ${sends})) AS made
        RETURNING id, email
      ), sent AS (
        INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, variant_id,
                              idempotency_key, sent_at)
        SELECT email, id, 'sequence', 1, 'e1', ${id}, 'test:' || id::text, ${at} FROM people
        RETURNING id
      ), numbered AS (SELECT id, row_number() OVER () AS place FROM sent)
      INSERT INTO message_reactions (message_id, reaction, at)
      SELECT id, 'unsubscribed', ${at}::timestamptz FROM numbered WHERE place <= ${left}
      UNION ALL
      SELECT id, 'paused', ${at}::timestamptz FROM numbered WHERE place <= ${paused}
    `;
  /** The wordings of this test's step that take turns. */
  const inTurn = async () =>
    (await app.begin((tx) => approvedSequenceVariants(tx, [step]))).map(({ id }) => id).sort();
  const itemOf = async (id: string) =>
    (await openQueueItems(app)).items.find(({ subject }) => subject === `message_variant:${id}`);
  const decide = (itemId: string, decision: 'retire' | 'keep', reason?: string, now = NOW) =>
    decideQueueItem(app, itemId, { founderId, decision, now, ...(reason ? { reason } : {}) });

  it('puts the wording after which people leave before the founders, once', async () => {
    const [good, bad] = [await wording('Your code is ready'), await wording('Last chance')];
    await send(good, 120, { left: 3, paused: 1 });
    await send(bad, 42, { left: 5 });
    expect(await reportHarmfulVariants(app, NOW)).toEqual([bad]);
    expect(await reportHarmfulVariants(app, NOW)).toEqual([]);

    const item = await itemOf(bad);
    expect(item).toMatchObject({
      kind: 'variant_harm',
      urgent: false,
      // Nothing is decided by itself: with few emails it can be chance.
      rule: null,
      evidence: {
        subject: 'Last chance',
        what: ['harmed'],
        own: { sends: 42, harmed: 5, paused: 0 },
        others: { sends: 120, harmed: 3, paused: 1 },
        since: null,
        until: ago(72).toISOString(),
      },
    });
    const kind = QUEUE_KINDS.variant_harm;
    expect(kind.title(item?.evidence)).toBe('More people leave after “Last chance”');
    expect(kind.show(item?.evidence)).toEqual([
      {
        heading: 'Why it is here',
        text: 'After this email people unsubscribe or report spam more than twice as often as after the others of its step. When the numbers are small, it can be chance.',
        rows: [
          {
            label: 'Unsubscribed or reported spam',
            value: { text: '5 of 42 (11.9%), after the others 3 of 120 (2.5%)' },
          },
          {
            label: 'Paused our emails',
            value: { text: '0 of 42 (0%), after the others 1 of 120 (0.8%)' },
          },
          { label: 'Sent by', value: { at: ago(72).toISOString() } },
        ],
      },
    ]);
    // What it says, as it stands now.
    const sources = { sql: app, sealing: null as never };
    expect(item && (await liveEvidence(sources, item))).toEqual([
      {
        heading: 'The email',
        rows: [
          { label: 'Step', value: { code: step } },
          { label: 'Status', value: { text: 'Approved, slot 2' } },
          { label: 'Subject', value: { text: 'Last chance' } },
          { label: 'Preheader', value: { text: 'Your code is inside.' } },
          { label: 'Signed', value: { text: 'Ada' } },
        ],
        text: 'First.\n\nSecond.',
      },
    ]);
    // It keeps its turn until a founder decides.
    expect(await inTurn()).toEqual([good, bad].sort());
  });

  it('counts pauses by themselves, and those who complained with those who left', async () => {
    const [good, bad] = [await wording('Calm'), await wording('Loud')];
    await send(good, 60);
    await send(bad, 60, { left: 1, paused: 2 });
    // One of those who had not left by the link.
    await db.sql`
      UPDATE messages SET provider_id = 'loud-1' WHERE id = (
        SELECT id FROM messages m WHERE variant_id = ${bad} AND NOT EXISTS (
          SELECT 1 FROM message_reactions WHERE message_id = m.id
        ) LIMIT 1
      )
    `;
    await db.sql`INSERT INTO email_harm VALUES ('loud-1', 'complaint', ${NOW})`;
    expect(await reportHarmfulVariants(app, NOW)).toEqual([bad]);
    const evidence = (await itemOf(bad))?.evidence;
    expect(evidence).toMatchObject({
      what: ['harmed', 'paused'],
      own: { sends: 60, harmed: 2, paused: 2 },
    });
    const kind = QUEUE_KINDS.variant_harm;
    expect(kind.title(evidence)).toBe('More people leave or pause our emails after “Loud”');
    expect(kind.show(evidence)[0]?.text).toMatch(
      /^After this email people unsubscribe or report spam, and pause our emails more than twice/,
    );
  });

  it('waits for 30 emails whose 72 hours are over, with this wording and with the others', async () => {
    const [one, two] = [await wording('One'), await wording('Two')];
    await send(one, 29, { left: 29 });
    await send(two, 200);
    // Whoever had this an hour less than 72 hours ago may still answer, or leave.
    await send(one, 50, { left: 50, at: ago(71) });
    expect(await reportHarmfulVariants(app, NOW)).toEqual([]);
    expect(await reportHarmfulVariants(app, new Date(NOW.getTime() + 3_600_000))).toEqual([one]);

    await send(await wording('Alone', `alone_${n}`), 300, { left: 300 });
    expect(await reportHarmfulVariants(app, NOW)).toEqual([]);
  });

  it('compares with every other wording of the step, retired ones too, and no other step', async () => {
    const [old, now] = [await wording('Old'), await wording('New')];
    await send(old, 30, { left: 2 });
    await retireVariant(app, old, { founderId, reason: 'Two are enough' });
    await send(now, 30, { left: 4 });
    await send(await wording('Elsewhere', `other_${n}`), 500);
    expect(await reportHarmfulVariants(app, NOW)).toEqual([]);
    await send(now, 1, { left: 1 });
    expect(await reportHarmfulVariants(app, NOW)).toEqual([now]);
    // A retired one does no more harm, whatever it did.
    await send(old, 30, { left: 30 });
    expect(await reportHarmfulVariants(app, NOW)).toEqual([]);
  });

  it('retires it when a founder says so, on record, and it is never sent again', async () => {
    const [good, bad] = [await wording('Kept'), await wording('Gone')];
    await send(good, 30);
    await send(bad, 30, { left: 2 });
    await reportHarmfulVariants(app, NOW);
    const item = await itemOf(bad);
    const outcome = await decide(item?.id ?? '', 'retire');
    expect(outcome).toMatchObject({ by: 'founder', decision: 'retire' });
    expect(await getVariant(app, bad)).toMatchObject({ status: 'retired' });
    expect(await inTurn()).toEqual([good]);
    const [audit] = await db.sql`
      SELECT actor, reason, before->>'status' AS before, after->>'status' AS after FROM audit_log
      WHERE action = 'message_variant.retire' AND entity = ${`message_variant:${bad}`}
    `;
    expect(audit).toEqual({
      actor: `founder:${founderId}`,
      reason: `It did harm, as founder_queue_item:${item?.id ?? ''} says`,
      before: 'approved',
      after: 'retired',
    });
    expect(await reportHarmfulVariants(app, NOW)).toEqual([]);
  });

  it('closes when it was retired from its own page before, and cannot be kept then', async () => {
    const [good, bad] = [await wording('Kept'), await wording('Gone')];
    await send(good, 30);
    await send(bad, 30, { left: 2 });
    await reportHarmfulVariants(app, NOW);
    const id = (await itemOf(bad))?.id ?? '';
    await retireVariant(app, bad, { founderId, reason: 'I did not like it' });
    await expect(decide(id, 'keep', 'Chance')).rejects.toThrow(/has been retired since/);
    expect(await itemOf(bad)).toBeDefined();
    await decide(id, 'retire');
    expect(await itemOf(bad)).toBeUndefined();
    // Its history says once that it was retired.
    const retired = await db.sql`
      SELECT 1 FROM audit_log
      WHERE action = 'message_variant.retire' AND entity = ${`message_variant:${bad}`}
    `;
    expect(retired).toHaveLength(1);
  });

  it('starts to count again when a founder keeps it, with what was not counted yet', async () => {
    const [good, bad] = [await wording('Calm'), await wording('Loud')];
    await send(good, 100);
    await send(bad, 30, { left: 3 });
    await reportHarmfulVariants(app, NOW);
    const id = (await itemOf(bad))?.id ?? '';
    await expect(decide(id, 'keep')).rejects.toMatchObject({ code: 'reason_needed' });
    await decide(id, 'keep', 'Three friends of one streamer');
    expect(await getVariant(app, bad)).toMatchObject({ status: 'approved' });
    expect(await reportHarmfulVariants(app, NOW)).toEqual([]);

    // These went out before the founder decided, and nobody had counted them.
    await send(bad, 29, { left: 2, at: ago(50) });
    await send(good, 30, { at: ago(50) });
    const later = new Date(NOW.getTime() + 48 * 3_600_000);
    expect(await reportHarmfulVariants(app, later)).toEqual([]);
    await send(bad, 1, { at: ago(50) });
    expect(await reportHarmfulVariants(app, later)).toEqual([bad]);
    const evidence = (await itemOf(bad))?.evidence;
    expect(evidence).toMatchObject({
      own: { sends: 30, harmed: 2 },
      others: { sends: 30, harmed: 0 },
      since: ago(72).toISOString(),
    });
    const [section] = QUEUE_KINDS.variant_harm.show(evidence);
    expect(section?.rows).toContainEqual({
      label: 'Sent after',
      value: { at: ago(72).toISOString() },
    });

    // Kept once more: neither count has it here again.
    await decide((await itemOf(bad))?.id ?? '', 'keep', 'Still chance', later);
    expect(await reportHarmfulVariants(app, later)).toEqual([]);
  });

  it('opens one item for two runs at once, and none again while a founder keeps it', async () => {
    const [good, bad] = [await wording('Calm'), await wording('Loud')];
    await send(good, 30);
    await send(bad, 30, { left: 2 });
    const both = await Promise.all([
      reportHarmfulVariants(app, NOW),
      reportHarmfulVariants(app, NOW),
    ]);
    expect(both.flat()).toEqual([bad]);

    // The founder's decision is on its way as the next run looks.
    const id = (await itemOf(bad))?.id ?? '';
    let run: Promise<string[]> = Promise.resolve([]);
    await db.sql.begin(async (tx) => {
      const at = new Date(NOW.getTime() + 1000);
      await tx`
        UPDATE founder_queue_items
        SET status = 'resolved', resolution = 'keep', resolved_by = ${founderId}, resolved_at = ${at}
        WHERE id = ${id}
      `;
      await tx`
        INSERT INTO audit_log (actor, action, entity, reason, at)
        VALUES (${`founder:${founderId}`}, 'founder_queue.decide', ${`founder_queue_item:${id}`},
                'Chance', ${at})
      `;
      run = reportHarmfulVariants(app, NOW);
      await someoneWaits(db.sql);
    });
    expect(await run).toEqual([]);
    expect(await itemOf(bad)).toBeUndefined();
  });

  it('says nothing of a wording that is retired as it looks', async () => {
    const [good, bad] = [await wording('Calm'), await wording('Loud')];
    await send(good, 30);
    await send(bad, 30, { left: 2 });
    let run: Promise<string[]> = Promise.resolve([]);
    await db.sql.begin(async (tx) => {
      await tx`UPDATE message_variants SET status = 'retired' WHERE id = ${bad}`;
      run = reportHarmfulVariants(app, NOW);
      await someoneWaits(db.sql);
    });
    expect(await run).toEqual([]);
    expect(await itemOf(bad)).toBeUndefined();
  });

  it('leaves drafts and steps without results alone', async () => {
    await db.sql`
      INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
      VALUES (${step}, 1, 'Draft', 'Preheader', ${`Text ${randomUUID()}.\n\nMore.`})
    `;
    await wording('Never sent');
    expect(await reportHarmfulVariants(app, NOW)).toEqual([]);
  });
});
