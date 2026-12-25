import { randomUUID } from 'node:crypto';

import type { Page } from '@playwright/test';
import { pollActivation, startActivation } from '@sp/db';

import { withAdmin } from './db';

/** A game that waits to be activated, as its SDK does it (plan 8.2). */
export interface WaitingGame {
  /** The code on its screen, without the hyphen. */
  code: string;
  /** What its next poll hears. */
  hears: () => Promise<string>;
}

/** Starts the horror game on a device, which shows a code. */
export async function startGame(
  deviceName: string,
  {
    installId = randomUUID(),
    now = new Date(),
  }: {
    /** The same one for the same installation. */
    installId?: string;
    /** When it was started. */
    now?: Date;
  } = {},
): Promise<WaitingGame> {
  const request = { game: 'horror', installId, platform: 'windows' as const, deviceName };
  const started = await withAdmin((sql) => sql.begin((tx) => startActivation(tx, request, now)));
  if (!started) throw new Error('no such game');
  const { deviceCode, userCode } = started;
  return {
    code: userCode,
    hears: () =>
      withAdmin(async (sql) => {
        const polled = await sql.begin((tx) => pollActivation(tx, { deviceCode, installId }));
        return polled.status;
      }),
  };
}

/** Gives someone a copy of the horror game, active on these devices. */
export async function giveCopy(
  userId: string,
  {
    kind = 'creator',
    devices = [],
    lastSeen = new Date(),
  }: { kind?: 'creator' | 'review'; devices?: readonly string[]; lastSeen?: Date } = {},
): Promise<void> {
  await withAdmin(async (sql) => {
    const [copy] = await sql<{ id: string; game_id: string }[]>`
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT ${userId}, id, ${kind} FROM games WHERE slug = 'horror'
      RETURNING id, game_id
    `;
    if (!copy) throw new Error('no such game');
    for (const [i, name] of devices.entries()) {
      const seen = new Date(lastSeen.getTime() - i * 86_400_000);
      await sql`
        INSERT INTO devices (entitlement_id, user_id, game_id, install_id, platform, device_name,
                             first_seen, last_seen)
        VALUES (${copy.id}, ${userId}, ${copy.game_id}, gen_random_uuid(), 'windows', ${name},
                ${seen}, ${seen})
      `;
    }
  });
}

/**
 * Puts a game on sale while `body` runs. Every store page shows the games, so a check that uses it
 * is tagged `CHANGES_GAMES`.
 */
export async function whileOnSale<T>(slug: string, body: () => Promise<T>): Promise<T> {
  const [before] = await withAdmin(
    (sql) => sql<{ status: string }[]>`SELECT status FROM games WHERE slug = ${slug}`,
  );
  const set = (status: string) =>
    withAdmin((sql) => sql`UPDATE games SET status = ${status} WHERE slug = ${slug}`);
  await set('on_sale');
  try {
    return await body();
  } finally {
    await set(before?.status ?? 'announced');
  }
}

export const codeField = (page: Page) => page.getByLabel('Code on your game’s screen');

/** Types a code on `/activate`; its last letter sends it. */
export async function typeCode(page: Page, code: string): Promise<void> {
  // Every check comes from one address, which has 20 tries in 15 minutes.
  await withAdmin(
    (sql) => sql`DELETE FROM rate_limit_hits WHERE bucket LIKE 'activate.user_code:%'`,
  );
  await codeField(page).pressSequentially(code);
}
