import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DASHBOARD_DEFAULTS,
  dashboardSettings,
  isCreatorLive,
  saveDashboardSetting,
} from './dashboard-settings';
import { useMigratedDatabase } from './test-helpers';

/** A creator's dashboard settings (0033; design 7.3, 8.1, 8.2) on a real database, as the app. */
describe('dashboard settings', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  const NOW = new Date('2027-01-10T12:00:00Z');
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

  async function creator(): Promise<string> {
    n += 1;
    const email = `settings${n}@example.com`;
    const [user] = await app<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const [row] = await app<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${user?.id ?? ''}, ${`settings_${n}`})
      RETURNING id
    `;
    return row?.id ?? '';
  }

  it('starts with shortcuts on and streamer-safe mode off, but on by itself when live', async () => {
    expect(await dashboardSettings(app, await creator())).toEqual(DASHBOARD_DEFAULTS);
    expect(DASHBOARD_DEFAULTS).toEqual({
      shortcuts: true,
      streamerSafe: false,
      streamerSafeAuto: true,
    });
  });

  it('changes one setting at a time, for one creator', async () => {
    const maya = await creator();
    const other = await creator();
    await saveDashboardSetting(app, maya, 'streamerSafe', true, NOW);
    expect(await dashboardSettings(app, maya)).toEqual({
      ...DASHBOARD_DEFAULTS,
      streamerSafe: true,
    });
    await saveDashboardSetting(app, maya, 'shortcuts', false, NOW);
    await saveDashboardSetting(app, maya, 'streamerSafeAuto', false, NOW);
    await saveDashboardSetting(app, maya, 'streamerSafe', false, NOW);
    expect(await dashboardSettings(app, maya)).toEqual({
      shortcuts: false,
      streamerSafe: false,
      streamerSafeAuto: false,
    });
    expect(await dashboardSettings(app, other)).toEqual(DASHBOARD_DEFAULTS);
  });

  it('says a creator is live on either platform, or maybe live until a time on YouTube', async () => {
    const maya = await creator();
    const status = (platform: string, isLive: boolean, maybeUntil: Date | null) => app`
      INSERT INTO live_status (creator_id, platform, is_live, since, maybe_live_until)
      VALUES (${maya}, ${platform}, ${isLive}, ${NOW}, ${maybeUntil})
      ON CONFLICT (creator_id, platform)
      DO UPDATE SET is_live = excluded.is_live, maybe_live_until = excluded.maybe_live_until
    `;
    expect(await isCreatorLive(app, maya, NOW)).toBe(false);
    await status('twitch', true, null);
    expect(await isCreatorLive(app, maya, NOW)).toBe(true);
    expect(await isCreatorLive(app, await creator(), NOW)).toBe(false);

    await status('twitch', false, null);
    await status('youtube', false, new Date(NOW.getTime() + 60_000));
    expect(await isCreatorLive(app, maya, NOW)).toBe(true);
    expect(await isCreatorLive(app, maya, new Date(NOW.getTime() + 60_000))).toBe(false);
  });
});
