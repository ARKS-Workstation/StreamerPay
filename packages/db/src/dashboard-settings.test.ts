import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  creatorSeenLive,
  DASHBOARD_DEFAULTS,
  dashboardSettings,
  isCreatorLive,
  saveDashboardSetting,
  saveTimeZone,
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
      ...{ earlyBuilds: false, liveNow: false },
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
      ...{ earlyBuilds: false, liveNow: false },
    });
    expect(await dashboardSettings(app, other)).toEqual(DASHBOARD_DEFAULTS);
  });

  /** Writes what we see of a creator on a platform, as the code that watches it does. */
  const see = (
    creatorId: string,
    platform: 'twitch' | 'youtube',
    isLive: boolean,
    maybeUntil: Date | null = null,
  ) => app`
    INSERT INTO live_status (creator_id, platform, is_live, since, maybe_live_until)
    VALUES (${creatorId}, ${platform}, ${isLive}, ${NOW}, ${maybeUntil})
    ON CONFLICT (creator_id, platform)
    DO UPDATE SET is_live = excluded.is_live, maybe_live_until = excluded.maybe_live_until
  `;

  it('keeps the time zone that their browser named last, if there is one of that name', async () => {
    const maya = await creator();
    const zone = async () => {
      const [row] = await db.sql<{ zone: string | null; at: Date }[]>`
        SELECT time_zone AS zone, updated_at AS at FROM dashboard_settings
        WHERE creator_id = ${maya}
      `;
      return row ? [row.zone, row.at] : null;
    };
    const later = new Date(NOW.getTime() + 1000);
    await saveTimeZone(app, maya, 'Mars/Olympus_Mons', NOW);
    expect(await zone()).toBeNull();
    await saveTimeZone(app, maya, 'Europe/Stockholm', NOW);
    expect(await zone()).toEqual(['Europe/Stockholm', NOW]);
    expect(await dashboardSettings(app, maya)).toEqual(DASHBOARD_DEFAULTS);
    // Every page they open names it again.
    await saveTimeZone(app, maya, 'Europe/Stockholm', later);
    await saveTimeZone(app, maya, "'; DROP TABLE creators; --", later);
    expect(await zone()).toEqual(['Europe/Stockholm', NOW]);
    await saveDashboardSetting(app, maya, 'shortcuts', false, NOW);
    await saveTimeZone(app, maya, 'America/New_York', later);
    expect(await zone()).toEqual(['America/New_York', later]);
    expect(await dashboardSettings(app, maya)).toMatchObject({ shortcuts: false });
  });

  it('says a creator is live on either platform, or maybe live until a time on YouTube', async () => {
    const maya = await creator();
    const later = new Date(NOW.getTime() + 60_000);
    expect(await creatorSeenLive(app, maya, NOW)).toBeNull();
    await see(maya, 'twitch', true);
    expect(await creatorSeenLive(app, maya, NOW)).toBe('live');
    expect(await isCreatorLive(app, maya, NOW)).toBe(true);
    expect(await creatorSeenLive(app, await creator(), NOW)).toBeNull();

    await see(maya, 'youtube', false, later);
    expect(await creatorSeenLive(app, maya, NOW)).toBe('live');
    await see(maya, 'twitch', false);
    expect(await creatorSeenLive(app, maya, NOW)).toBe('maybe');
    expect(await isCreatorLive(app, maya, NOW)).toBe(true);
    expect(await creatorSeenLive(app, maya, later)).toBeNull();
    expect(await isCreatorLive(app, maya, later)).toBe(false);
  });

  /** The database compares with its own clock when it turns the mode on. */
  describe('streamer-safe mode when they go live (design 8.1)', () => {
    const inAnHour = new Date(Date.now() + 3_600_000);
    const anHourAgo = new Date(Date.now() - 3_600_000);
    const isSafe = async (creatorId: string) =>
      (await dashboardSettings(app, creatorId)).streamerSafe;
    const turnOff = (creatorId: string) =>
      saveDashboardSetting(app, creatorId, 'streamerSafe', false, NOW);

    it('turns on, whether or not they ever changed a setting, and leaves the others', async () => {
      const [maya, alex, other] = [await creator(), await creator(), await creator()];
      await saveDashboardSetting(app, alex, 'shortcuts', false, NOW);
      await see(maya, 'twitch', false);
      expect(await isSafe(maya)).toBe(false);
      await see(maya, 'twitch', true);
      await see(alex, 'twitch', true);
      expect(await dashboardSettings(app, maya)).toEqual({
        ...DASHBOARD_DEFAULTS,
        streamerSafe: true,
      });
      expect(await dashboardSettings(app, alex)).toEqual({
        shortcuts: false,
        streamerSafe: true,
        streamerSafeAuto: true,
        ...{ earlyBuilds: false, liveNow: false },
      });
      expect(await isSafe(other)).toBe(false);
    });

    it('stays on when the stream ends, and off once they turn it off, until the next one', async () => {
      const maya = await creator();
      await see(maya, 'twitch', true);
      await see(maya, 'twitch', false);
      expect(await isSafe(maya)).toBe(true);
      await turnOff(maya);
      await see(maya, 'twitch', false);
      expect(await isSafe(maya)).toBe(false);

      await see(maya, 'twitch', true);
      expect(await isSafe(maya)).toBe(true);
      await turnOff(maya);
      // A category change, the poll, a video on YouTube: still the same time on air.
      await see(maya, 'twitch', true);
      await see(maya, 'youtube', false, inAnHour);
      await see(maya, 'twitch', false);
      expect(await isSafe(maya)).toBe(false);
    });

    it('counts maybe live on YouTube, once until that has run out', async () => {
      const maya = await creator();
      await see(maya, 'youtube', false, anHourAgo);
      expect(await isSafe(maya)).toBe(false);
      await see(maya, 'youtube', false, inAnHour);
      expect(await isSafe(maya)).toBe(true);
      await turnOff(maya);
      // Another notice, and the guess grows older: still the same guess.
      await see(maya, 'youtube', false, new Date(inAnHour.getTime() + 60_000));
      expect(await isSafe(maya)).toBe(false);
      await see(maya, 'youtube', false, anHourAgo);
      await see(maya, 'youtube', false, inAnHour);
      expect(await isSafe(maya)).toBe(true);
    });

    it('turns on for a stream we are sure of, though they turned it off after a guess', async () => {
      const [maya, alex] = [await creator(), await creator()];
      for (const [who, platform] of [
        [maya, 'twitch'],
        [alex, 'youtube'],
      ] as const) {
        // An upload to YouTube: maybe live, and they are not.
        await see(who, 'youtube', false, inAnHour);
        await turnOff(who);
        await see(who, platform, true, platform === 'youtube' ? inAnHour : null);
        expect(await isSafe(who)).toBe(true);
        // Their own word holds for the rest of the stream, whatever YouTube says.
        await turnOff(who);
        await see(who, 'youtube', platform === 'youtube', new Date(inAnHour.getTime() + 60_000));
        await see(who, platform, true, platform === 'youtube' ? inAnHour : null);
        expect(await isSafe(who)).toBe(false);
      }
      // The same stream on the second platform.
      await see(maya, 'youtube', true, inAnHour);
      expect(await isSafe(maya)).toBe(false);
    });

    it('is theirs to stop; letting it again while live turns it on at once', async () => {
      const maya = await creator();
      await saveDashboardSetting(app, maya, 'streamerSafeAuto', false, NOW);
      await saveDashboardSetting(app, maya, 'streamerSafeAuto', true, NOW);
      expect(await isSafe(maya)).toBe(false);
      await saveDashboardSetting(app, maya, 'streamerSafeAuto', false, NOW);
      await see(maya, 'twitch', true);
      expect(await isSafe(maya)).toBe(false);
      await saveDashboardSetting(app, maya, 'streamerSafeAuto', true, NOW);
      expect(await isSafe(maya)).toBe(true);
    });
  });
});
