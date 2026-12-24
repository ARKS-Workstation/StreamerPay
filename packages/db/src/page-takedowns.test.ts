import { DATABASE_HOOK_TIMEOUT_MS } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { creatorPageCode, usableCodes } from './codes';
import { issueConsoleInvite } from './console';
import { creatorPage, creatorPageStream, creatorPageVideos, reportedPage } from './creator-page';
import {
  listTakedowns,
  PageChangeError,
  putBackPagePart,
  takeDownPagePart,
  takenOffPage,
  type PagePart,
} from './page-takedowns';
import { asApp, atOnce, seedCreator, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-02-01T09:00:00Z');
const minutes = (count: number) => new Date(NOW.getTime() + count * 60_000);

/** Creator Terms 24.5: a page, its picture or a video comes down after a report. */
describe('what founders take off a streamer’s page (Creator Terms 24.5)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let ada = '';
  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ada = (await issueConsoleInvite(db.sql, { email: 'ada@owner.test', now: NOW })).userId;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => app.end({ timeout: 5 }));

  const by = (reason = 'It is somebody else’s picture.', now = NOW) => ({
    founderId: ada,
    reason,
    now,
  });
  const at = (handle: string, part: PagePart = 'page', videoId: string | null = null) => ({
    handle,
    part,
    videoId,
  });
  const problem = async (change: Promise<unknown>) => {
    try {
      await change;
    } catch (error) {
      if (error instanceof PageChangeError) return error.code;
      throw error;
    }
    return 'none';
  };
  const audits = (handle: string) => db.sql`
    SELECT actor, action, before, after, reason FROM audit_log
    WHERE entity = ${`creator_page:${handle}`} ORDER BY at, id
  `;

  const PICTURE = 'https://static-cdn.jtvnw.net/jtv_user_pictures/one-profile_image-300x300.png';
  /** A streamer with a page: a code, a Twitch channel that is live, a picture and two videos. */
  async function streamer(handle: string) {
    const { creatorId } = await seedCreator(db.sql, handle);
    await db.sql`
      INSERT INTO creator_codes (code, creator_id, is_primary)
      VALUES (${handle.toUpperCase()}, ${creatorId}, true)
    `;
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, login,
                            avatar_url, verified_via)
      VALUES (${creatorId}, 'twitch', ${`tw_${handle}`}, ${handle}, ${handle}, ${PICTURE}, 'oauth')
    `;
    await db.sql`
      INSERT INTO live_status (creator_id, platform, is_live, since)
      VALUES (${creatorId}, 'twitch', true, ${NOW})
    `;
    for (const [n, title] of [
      [1, 'First night'],
      [2, 'Second night'],
    ] as const) {
      await addVideo(creatorId, `${handle}_v${n}`, title, minutes(n));
    }
    return creatorId;
  }
  const addVideo = (creatorId: string, id: string, title: string, publishedAt: Date) => db.sql`
    INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, title,
                        published_at, evidence)
    VALUES (${creatorId}, 'youtube', 'UCaaaaaaaaaaaaaaaaaaaaaa', ${id}, ${title}, ${publishedAt}, '{}')
  `;
  const videoIds = async (creatorId: string) =>
    (await creatorPageVideos(app, creatorId)).map((video) => video.id);

  it('takes a page away from everyone, and its code works in every other link', async () => {
    const creatorId = await streamer('page_one');
    await takeDownPagePart(app, at('page_one'), by('It pretends to be someone else.'));
    expect(await creatorPage(app, 'page_one')).toBeNull();
    expect(await creatorPageCode(app, 'page_one')).toBeNull();
    expect(await creatorPageStream(app, 'page_one')).toBeNull();
    // A code is stopped by a suspension, and by nothing else (plan 6.2).
    expect(await usableCodes(app, ['page_one'])).toMatchObject([{ code: 'PAGE_ONE', creatorId }]);
    expect(await takenOffPage(app, creatorId)).toEqual([
      {
        part: 'page',
        videoId: null,
        title: null,
        publishedAt: null,
        reason: 'It pretends to be someone else.',
        at: NOW,
      },
    ]);

    await putBackPagePart(app, at('page_one'), by('The report was wrong.', minutes(5)));
    expect(await creatorPage(app, 'page_one')).toMatchObject({ code: 'PAGE_ONE' });
    expect(await creatorPageStream(app, 'page_one')).toMatchObject({ login: 'page_one' });
    expect(await takenOffPage(app, creatorId)).toEqual([]);
    expect(await audits('page_one')).toEqual([
      {
        actor: `founder:${ada}`,
        action: 'creator_page.take_down',
        before: { part: 'page', shown: true },
        after: { part: 'page', shown: false },
        reason: 'It pretends to be someone else.',
      },
      {
        actor: `founder:${ada}`,
        action: 'creator_page.put_back',
        before: { part: 'page', shown: false },
        after: { part: 'page', shown: true },
        reason: 'The report was wrong.',
      },
    ]);
  });

  it('takes the picture away and leaves the page, also when the channel gets a new picture', async () => {
    const creatorId = await streamer('picture_one');
    await takeDownPagePart(app, at('picture_one', 'picture'), by());
    expect(await creatorPage(app, 'picture_one')).toMatchObject({ avatarUrl: null });
    await db.sql`
      UPDATE channels SET avatar_url = 'https://static-cdn.jtvnw.net/another.png'
      WHERE creator_id = ${creatorId}
    `;
    expect(await creatorPage(app, 'picture_one')).toMatchObject({ avatarUrl: null });
    await putBackPagePart(app, at('picture_one', 'picture'), by('Checked.', minutes(1)));
    expect(await creatorPage(app, 'picture_one')).toMatchObject({
      avatarUrl: 'https://static-cdn.jtvnw.net/another.png',
    });
  });

  it('takes one video away, also when it is deleted here and detected again', async () => {
    const creatorId = await streamer('video_one');
    expect(await videoIds(creatorId)).toEqual(['video_one_v2', 'video_one_v1']);
    await takeDownPagePart(app, at('video_one', 'video', 'video_one_v2'), by());
    expect(await videoIds(creatorId)).toEqual(['video_one_v1']);
    expect(await takenOffPage(app, creatorId)).toMatchObject([
      { part: 'video', videoId: 'video_one_v2', title: 'Second night' },
    ]);

    await db.sql`DELETE FROM videos WHERE platform_video_id = 'video_one_v2'`;
    expect(await takenOffPage(app, creatorId)).toMatchObject([
      { part: 'video', videoId: 'video_one_v2', title: null },
    ]);
    await addVideo(creatorId, 'video_one_v2', 'Second night, again', minutes(2));
    expect(await videoIds(creatorId)).toEqual(['video_one_v1']);

    await putBackPagePart(app, at('video_one', 'video', 'video_one_v2'), by('Fine.', minutes(3)));
    expect(await videoIds(creatorId)).toEqual(['video_one_v2', 'video_one_v1']);
    expect(await audits('video_one')).toMatchObject([
      {
        action: 'creator_page.take_down',
        before: { part: 'video', videoId: 'video_one_v2', shown: true },
      },
      { action: 'creator_page.put_back', after: { videoId: 'video_one_v2', shown: true } },
    ]);
  });

  it('says why a change was not made, and then nothing is in the audit log', async () => {
    await streamer('wrong_one');
    await streamer('other_one');
    expect(await problem(takeDownPagePart(app, at('nobody_here'), by()))).toBe('unknown_page');
    expect(await problem(putBackPagePart(app, at('nobody_here'), by()))).toBe('unknown_page');
    // A video of somebody else's is not on this page.
    for (const video of ['other_one_v1', 'never_was']) {
      expect(await problem(takeDownPagePart(app, at('wrong_one', 'video', video), by()))).toBe(
        'unknown_video',
      );
    }
    expect(await problem(putBackPagePart(app, at('wrong_one'), by()))).toBe('not_down');
    expect(await audits('wrong_one')).toEqual([]);

    await takeDownPagePart(app, at('wrong_one'), by());
    expect(await problem(takeDownPagePart(app, at('wrong_one'), by()))).toBe('down_already');
    // One part says nothing about another.
    expect(await problem(putBackPagePart(app, at('wrong_one', 'picture'), by()))).toBe('not_down');
    await takeDownPagePart(app, at('wrong_one', 'picture'), by());
    expect(await audits('wrong_one')).toHaveLength(2);
  });

  it('is done once when two founders press at the same moment', async () => {
    const creatorId = await streamer('twice_one');
    const both = (change: () => Promise<void>) =>
      atOnce(db.sql, (tx) => tx`LOCK TABLE page_takedowns IN ACCESS EXCLUSIVE MODE`, [
        () => problem(change()),
        () => problem(change()),
      ]);
    const down = await both(() => takeDownPagePart(app, at('twice_one'), by()));
    expect(down.sort()).toEqual(['down_already', 'none']);
    expect(await takenOffPage(app, creatorId)).toHaveLength(1);
    const back = await both(() => putBackPagePart(app, at('twice_one'), by('Back.', minutes(1))));
    expect(back.sort()).toEqual(['none', 'not_down']);
    expect(await audits('twice_one')).toHaveLength(2);
    // And it can come down again, with both decisions kept.
    await takeDownPagePart(app, at('twice_one'), by('Reported again.', minutes(2)));
    const [kept] = await db.sql`
      SELECT count(*)::int AS decisions FROM page_takedowns WHERE creator_id = ${creatorId}
    `;
    expect(kept).toEqual({ decisions: 2 });
  });

  it('shows a founder the page behind a report, whatever state it is in', async () => {
    const creatorId = await streamer('report_one');
    await takeDownPagePart(app, at('report_one', 'video', 'report_one_v1'), by('Not theirs.'));
    expect(await reportedPage(app, 'report_one')).toEqual({
      creatorId,
      handle: 'report_one',
      name: 'report_one',
      status: 'active',
      email: 'report_one@example.com',
      open: true,
      hasPicture: true,
      channels: [
        { platform: 'twitch', login: 'report_one', url: 'https://www.twitch.tv/report_one' },
      ],
      videos: [
        {
          id: 'report_one_v2',
          url: 'https://www.youtube.com/watch?v=report_one_v2',
          title: 'Second night',
          game: null,
          publishedAt: minutes(2),
        },
      ],
      off: [
        {
          part: 'video',
          videoId: 'report_one_v1',
          title: 'First night',
          publishedAt: minutes(1),
          reason: 'Not theirs.',
          at: NOW,
        },
      ],
    });
    expect(await reportedPage(app, 'nobody_here')).toBeNull();

    await takeDownPagePart(app, at('report_one'), by());
    expect(await reportedPage(app, 'report_one')).toMatchObject({ open: false, status: 'active' });
    await putBackPagePart(app, at('report_one'), by('Back.', minutes(1)));
    await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${creatorId}`;
    expect(await reportedPage(app, 'report_one')).toMatchObject({
      open: false,
      status: 'suspended',
    });
  });

  it('lists what is off now, the latest first, with who took it off', async () => {
    await db.sql`UPDATE page_takedowns SET put_back_at = taken_down_at, put_back_by = ${ada}
                 WHERE put_back_at IS NULL`;
    await streamer('list_one');
    await streamer('list_two');
    await takeDownPagePart(app, at('list_one'), by('First.', minutes(1)));
    await takeDownPagePart(app, at('list_two', 'video', 'list_two_v1'), by('Second.', minutes(2)));
    await takeDownPagePart(app, at('list_two', 'picture'), by('Third.', minutes(3)));
    await putBackPagePart(app, at('list_one'), by('Back.', minutes(4)));
    expect(await listTakedowns(app, 10)).toEqual([
      {
        handle: 'list_two',
        part: 'picture',
        videoId: null,
        reason: 'Third.',
        at: minutes(3),
        by: 'ada@owner.test',
      },
      {
        handle: 'list_two',
        part: 'video',
        videoId: 'list_two_v1',
        reason: 'Second.',
        at: minutes(2),
        by: 'ada@owner.test',
      },
    ]);
    expect(await listTakedowns(app, 1)).toHaveLength(1);
  });

  it('keeps what was decided: the application can’t rewrite or remove it (the database’s rule)', async () => {
    const creatorId = await streamer('rule_one');
    await takeDownPagePart(app, at('rule_one'), by());
    for (const change of [
      (tx: postgres.TransactionSql) => tx`UPDATE page_takedowns SET reason = 'x'`,
      (tx: postgres.TransactionSql) => tx`UPDATE page_takedowns SET taken_down_by = put_back_by`,
      (tx: postgres.TransactionSql) => tx`DELETE FROM page_takedowns`,
      (tx: postgres.TransactionSql) => tx`TRUNCATE page_takedowns`,
    ]) {
      await expect(asApp(db.sql, change)).rejects.toThrow(/permission denied/);
    }
    const add = (row: Record<string, unknown>) =>
      db.sql`INSERT INTO page_takedowns ${db.sql({
        creator_id: creatorId,
        part: 'picture',
        reason: 'x',
        taken_down_by: ada,
        taken_down_at: NOW,
        ...row,
      })}`;
    for (const [row, rule] of [
      [{ part: 'name' }, /page_takedowns_part_check/],
      [{ part: 'video' }, /page_takedowns_video/],
      [{ platform_video_id: 'rule_one_v1' }, /page_takedowns_video/],
      [{ reason: '' }, /page_takedowns_reason_check/],
      [{ reason: 'Two\nlines' }, /page_takedowns_reason_check/],
      [{ reason: 'x'.repeat(501) }, /page_takedowns_reason_check/],
      [{ put_back_at: NOW }, /page_takedowns_put_back/],
      [{ put_back_at: minutes(-1), put_back_by: ada }, /page_takedowns_put_back/],
      [{ part: 'page' }, /page_takedowns_one/],
    ] as const) {
      await expect(add(row), JSON.stringify(row)).rejects.toThrow(rule);
    }
  });
});
