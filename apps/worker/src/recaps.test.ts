import { balances, saveCreatorMailChoice, saveTimeZone, streamerRecaps } from '@sp/db';
import { seedStreamer, type SeededStreamer } from '@sp/db/fixtures';
import { seedSale } from '@sp/db/money-fixtures';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { recapJob, runRecaps } from './recaps';
import { useShop } from './test-shop';

const NOW = new Date('2027-05-10T22:00:00Z');
const HOUR = 60;
const DAY = 24 * HOUR;
/** So many minutes after `NOW`; before it, for fewer than none. */
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

/** The job that makes recaps and sends them (plan 9.10, T42). What is in one is tested in @sp/db. */
describe('the recaps that are due', { timeout: 30_000 }, () => {
  const shop = useShop();
  let made = 0;

  beforeAll(async () => {
    await shop.sql`
      UPDATE games SET status = 'on_sale', notify_closed_at = ${at(-90 * DAY)} WHERE slug = 'horror'
    `;
  });
  beforeEach(async () => {
    await shop.sql`DELETE FROM streams`;
    await shop.sql`DELETE FROM videos`;
    shop.now = NOW;
  });

  const streamer = async () => {
    const one = await seedStreamer(shop.sql, `made_${(made += 1)}`);
    await shop.sql`UPDATE creators SET created_at = ${at(-80 * DAY)} WHERE id = ${one.creatorId}`;
    return one;
  };
  /** A stream of an hour and a half that ended then, with its follow-up as the detector leaves it. */
  const streamed = async (
    { creatorId }: SeededStreamer,
    endedAt: number,
    { title = null, link = 'ok' }: { title?: string | null; link?: 'ok' | 'missing' } = {},
  ) => {
    const from = at(endedAt - 90);
    await shop.sql`
      WITH stream AS (
        INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                             title, started_at, ended_at, evidence, link_status, link_status_at)
        SELECT ${creatorId}, 'twitch', '77', ${`made-${(made += 1)}`}, id, ${title}, ${from},
               ${at(endedAt)}, ${shop.sql.json({ seen: [{ by: 'category', at: from }] })}, ${link},
               ${at(endedAt)}
        FROM games WHERE slug = 'horror' RETURNING id
      )
      INSERT INTO stream_followups (stream_id, kind, due_at)
      SELECT id, 'recap', ${at(endedAt + HOUR)} FROM stream
    `;
  };
  /** A video, after the first looks at its description. */
  const published = async (
    { creatorId }: SeededStreamer,
    when: number,
    title = 'Part one',
    link: 'ok' | 'missing' = 'ok',
  ) => {
    const id = `madevideo${(made += 1)}`;
    await shop.sql`
      INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, game_id,
                          title, published_at, evidence, link_status, link_status_at, links_looks)
      SELECT ${creatorId}, 'youtube', ${`UC${'m'.repeat(22)}`}, ${id}, id, ${title}, ${at(when)},
             ${shop.sql.json({ seen: [{ by: 'title', at: at(when) }] })}, ${link}, ${at(when)}, 4
      FROM games WHERE slug = 'horror'
    `;
    return id;
  };
  const sale = ({ code }: SeededStreamer, minute: number) =>
    seedSale(shop.sql, { code, at: at(minute) });
  const live = ({ creatorId }: SeededStreamer, on: boolean) => shop.sql`
    INSERT INTO live_status (creator_id, platform, is_live, since)
    VALUES (${creatorId}, 'twitch', ${on}, ${shop.now})
    ON CONFLICT (creator_id, platform) DO UPDATE SET is_live = ${on}
  `;

  const deps = () => ({ sql: shop.app, queue: shop.deps.queue, clock: () => shop.now });
  /** One run at that minute, and what the send job then does. */
  const run = async (minute = 0) => {
    shop.now = at(minute);
    const { failures, ...counts } = await runRecaps(deps(), 'request-of-a-test');
    expect(failures).toEqual([]);
    await shop.post();
    return counts;
  };
  const mailTo = ({ code }: SeededStreamer) =>
    shop.outbox.sent.filter(({ to }) => to === `${code.toLowerCase()}@streamer.test`);
  const latest = async ({ creatorId }: SeededStreamer) =>
    (await streamerRecaps(shop.app, { creatorId, now: shop.now }, { latest: true }))[0] ?? null;

  it('are made for every stream that ended an hour ago, and for every new video', async () => {
    const [maya, alex, soon] = [await streamer(), await streamer(), await streamer()];
    await streamed(maya, -HOUR);
    await streamed(soon, -HOUR + 1);
    await published(alex, -40);
    const lines: unknown[] = [];
    const context = { requestId: 'r', log: { info: (...line: unknown[]) => lines.push(line) } };
    const job = recapJob(deps());
    for (let again = 0; again < 2; again += 1) {
      await job.handler({}, context as unknown as JobContext);
    }
    expect(lines).toEqual([[{ streams: 1, videos: 1, emails: 2 }, 'made recaps']]);
    const platforms = [await latest(maya), await latest(alex), await latest(soon)];
    expect(platforms.map((recap) => recap?.platform ?? null)).toEqual(['twitch', 'youtube', null]);
  });

  it('go on to the others when one cannot be made, and the run fails', async () => {
    const [broken, fine] = [await streamer(), await streamer()];
    for (const one of [broken, fine]) await streamed(one, -HOUR);
    await shop.sql.unsafe(`
      CREATE FUNCTION refuse_one() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.creator_id = '${broken.creatorId}' THEN RAISE EXCEPTION 'refused by the test'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER refuse_one BEFORE INSERT ON recaps FOR EACH ROW EXECUTE FUNCTION refuse_one();
    `);
    const { failures, ...counts } = await runRecaps(deps(), 'r');
    expect(counts).toEqual({ streams: 1, videos: 0, emails: 1 });
    expect(failures).toHaveLength(1);
    const context = { requestId: 'r', log: { info: () => undefined } } as unknown as JobContext;
    await expect(recapJob(deps()).handler({}, context)).rejects.toThrow('could not be made');
    // It is still due.
    await shop.sql`DROP TRIGGER refuse_one ON recaps`;
    expect(await run()).toEqual({ streams: 1, videos: 0, emails: 1 });
  });

  it('tell by email what the dashboard says, to the cent of the ledger', async () => {
    const maya = await streamer();
    await streamed(maya, -3 * DAY, { title: 'Night one' });
    await sale(maya, -3 * DAY - 30);
    await run(-3 * DAY + HOUR);
    await streamed(maya, -HOUR, { title: 'Night two' });
    const { buyerUserId } = await sale(maya, -2 * HOUR);
    await sale(maya, -30);
    expect(await run()).toMatchObject({ streams: 1, emails: 1 });
    const [, mail] = mailTo(maya);
    const recap = await latest(maya);
    expect(recap).toMatchObject({ sales: 2, cents: 1524n, pendingCents: 1524n });
    expect(mail?.subject).toBe('Your stream brought 2 sales');
    expect(mail?.text).toContain('YOUR STREAM: NIGHT TWO');
    expect(mail?.text).toContain('$15.24 pending');
    expect(mail?.text).toMatch(
      /Sales +2\nSales, on average +1\nPending +\$15\.24\nYour share, on average +\$7\.62/,
    );
    const { pendingCents } = await balances(shop.app, maya.creatorId, NOW);
    expect(pendingCents).toBe(2286n);
    expect(mail?.text).toContain('Cleared $0.00, pending $22.86, of $25.00');
    // They can turn it off, and it says nothing of who bought or for how much.
    expect(mail?.html).toContain('https://streamerpay.example/unsubscribe?t=');
    expect(mail?.headers).toHaveProperty('List-Unsubscribe');
    const [buyer] = await shop.sql<{ email: string }[]>`
      SELECT email FROM users WHERE id = ${buyerUserId}
    `;
    for (const secret of [buyer?.email ?? '-', '26.99', '29.99']) {
      expect(`${mail?.text} ${mail?.html}`).not.toContain(secret);
    }
  });

  it('say in one friendly line that nothing was sold', async () => {
    const maya = await streamer();
    await streamed(maya, -HOUR, { title: 'Quiet night' });
    await run();
    const [mail] = mailTo(maya);
    expect(mail?.subject).toBe('Your stream recap');
    expect(mail?.text).toContain('0 sales');
    expect(mail?.text).toContain(
      'No sales from this one yet. Sales can arrive for days after a stream.',
    );
    expect(mail?.text).not.toContain('average');
  });

  it('come once in 24 hours, with everything since the last one', async () => {
    const maya = await streamer();
    await streamed(maya, -HOUR, { title: 'Morning' });
    expect(await run()).toMatchObject({ emails: 1 });
    await streamed(maya, 5 * HOUR, { title: 'Evening' });
    await sale(maya, 4 * HOUR);
    expect(await run(6 * HOUR)).toEqual({ streams: 1, videos: 0, emails: 0 });
    await published(maya, 20 * HOUR, 'The morning after');
    expect(await run(DAY - 1)).toEqual({ streams: 0, videos: 1, emails: 0 });
    expect(await run(DAY)).toEqual({ streams: 0, videos: 0, emails: 1 });
    expect(await run(2 * DAY)).toMatchObject({ emails: 0 });
    const [first, second, ...more] = mailTo(maya);
    expect(more).toEqual([]);
    expect(first?.text).toContain('YOUR STREAM: MORNING');
    expect(second?.subject).toBe('Your recap: 1 stream and 1 video');
    // The one that sold something leads, whichever came last.
    const [lead = '', other = ''] = (second?.text ?? '').split('YOUR VIDEO: THE MORNING AFTER');
    expect(lead).toMatch(/YOUR STREAM: EVENING\s+\$7\.62 pending/);
    expect(other).toContain('No sales from this one yet.');
    expect(second?.text).not.toContain('YOUR STREAM: MORNING');
  });

  it('wait while the streamer is live, and are no news any more after two days', async () => {
    const [maya, erik] = [await streamer(), await streamer()];
    for (const one of [maya, erik]) {
      await streamed(one, -HOUR);
      await live(one, true);
    }
    expect(await run()).toEqual({ streams: 2, videos: 0, emails: 0 });
    await live(maya, false);
    expect(await run(3 * HOUR)).toMatchObject({ emails: 1 });
    await live(erik, false);
    expect(await run(2 * DAY)).toMatchObject({ emails: 0 });
    expect([mailTo(maya).length, mailTo(erik).length]).toEqual([1, 0]);
    expect(await latest(erik)).not.toBeNull();
  });

  it('go to nobody who turned them off or paused our emails; the dashboard has them', async () => {
    const [maya, erik, sam] = [await streamer(), await streamer(), await streamer()];
    for (const one of [maya, erik, sam]) await streamed(one, -HOUR);
    await saveCreatorMailChoice(shop.app, maya.creatorId, 'recaps', false, NOW);
    await shop.sql`UPDATE creators SET paused_until = ${at(DAY)} WHERE id = ${erik.creatorId}`;
    // Of the switches this is the only one that matters.
    await saveCreatorMailChoice(shop.app, sam.creatorId, 'nudges', false, NOW);
    expect(await run()).toEqual({ streams: 3, videos: 0, emails: 1 });
    expect([maya, erik, sam].map((one) => mailTo(one).length)).toEqual([0, 0, 1]);
    expect(await latest(maya)).not.toBeNull();
    // What they missed does not come later either.
    await saveCreatorMailChoice(shop.app, maya.creatorId, 'recaps', true, at(HOUR));
    expect(await run(2 * HOUR)).toMatchObject({ emails: 0 });
  });

  it('bring the text for a link that is missing once, however long it is missing', async () => {
    const maya = await streamer();
    await published(maya, -2 * HOUR, 'No link here', 'missing');
    await streamed(maya, -HOUR, { title: 'Monday' });
    expect(await run()).toMatchObject({ emails: 1 });
    // They stream every evening, and nobody touches the video.
    await streamed(maya, DAY - HOUR, { title: 'Tuesday' });
    expect(await run(DAY)).toMatchObject({ emails: 1 });
    await published(maya, 2 * DAY - 2 * HOUR, 'Nor here', 'missing');
    await streamed(maya, 2 * DAY - HOUR, { title: 'Wednesday' });
    expect(await run(2 * DAY)).toMatchObject({ emails: 1 });
    const missing = mailTo(maya).map(({ text }) => text.match(/YOUR LINK IS MISSING ON.*/g));
    expect(missing).toEqual([
      ['YOUR LINK IS MISSING ON “NO LINK HERE”'],
      null,
      ['YOUR LINK IS MISSING ON “NOR HERE”'],
    ]);
  });

  it('name a day as it was where the streamer lives, and in UTC while we do not know', async () => {
    const [kim, maya] = [await streamer(), await streamer()];
    await saveTimeZone(shop.app, kim.creatorId, 'America/New_York', NOW);
    // From 01:00 on May 10 in UTC, which was nine in the evening of May 9 in New York. Only their
    // creator copy says that it was our game, so we have no title.
    for (const one of [kim, maya]) {
      await streamed(one, -19.5 * HOUR);
      await sale(one, -20.5 * HOUR);
    }
    expect(await run()).toMatchObject({ emails: 2 });
    const said = [kim, maya].map((one) => mailTo(one)[0]?.text ?? '');
    expect(said.map((text) => /YOUR STREAM: (MAY \d+)/.exec(text)?.[1])).toEqual([
      ...['MAY 9', 'MAY 10'],
    ]);
    expect(said.map((text) => /turns 30 days on (\w+ \d+)/.exec(text)?.[1])).toEqual([
      ...['Jun 8', 'Jun 9'],
    ]);
  });

  it('bring the text for a link that is missing, and stay away when nothing is left', async () => {
    const [maya, erik] = [await streamer(), await streamer()];
    await streamed(maya, -HOUR, { title: 'No link', link: 'missing' });
    const video = await published(erik, -HOUR);
    expect(await runRecaps(deps(), 'r')).toMatchObject({ emails: 2 });
    // YouTube no longer has the video when the email's turn comes.
    await shop.sql`DELETE FROM videos WHERE platform_video_id = ${video}`;
    await shop.post();
    expect(mailTo(erik)).toEqual([]);
    const [mail] = mailTo(maya);
    expect(mail?.text).toContain('YOUR LINK IS MISSING ON “NO LINK”');
    expect(mail?.text).toContain('Paste this in your chat and your About section:');
    expect(mail?.text).toContain(`https://streamerpay.example/games/horror?code=${maya.code}`);
  });
});
