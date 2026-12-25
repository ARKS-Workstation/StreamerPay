import {
  creatorMilestones,
  markMilestonesShown,
  MILESTONES,
  milestoneMoney,
  type Milestone,
  type MilestoneName,
  type SessionStore,
} from '@sp/db';
import { invitePitch } from '@sp/emails';
import { formatDate, type DateContext } from '@sp/ui/format';
import type postgres from 'postgres';
import { z } from 'zod';

import type { MilestoneCardView, UnlockRow } from '../dashboard-ui/milestones';
import { PERKS_ID, UNLOCKS_ID } from '../dashboard-ui/places';
import { currentCreator } from './creator';
import { webSessionStore, webSql } from './db';
import { errorResponse, readJsonBody } from './http';

/** What each milestone is called, in the list and on its card (design 9.3). */
const TITLES: Readonly<Record<MilestoneName, string>> = {
  code: 'Your code',
  link_live: 'Your link is live',
  invites: 'Invites unlocked',
  first_sale: 'First sale',
  first_sale_cleared: 'First sale cleared',
  first_payout: 'Payout sent',
  proven_seller: 'Proven seller',
};

/** The Unlocks list on Home: every milestone with its date, the latest first (design 7.2). */
export const unlockRows = (
  milestones: readonly Milestone[],
  { code, dates }: { code: string; dates: DateContext },
): UnlockRow[] =>
  milestones.map(({ name, at }) => ({
    name,
    title:
      name === 'code'
        ? `${TITLES.code}, ${code}`
        : name === 'first_payout'
          ? 'First payout sent'
          : TITLES[name],
    day: formatDate(at, dates),
  }));

type Line = Pick<MilestoneCardView, 'line' | 'money' | 'action'>;

/** What the card of one milestone says (design 9.3); the money is as it stands now. */
async function lineOf(
  sql: postgres.Sql,
  {
    creatorId,
    name,
    now,
    dates,
  }: { creatorId: string; name: MilestoneName; now: Date; dates: DateContext },
): Promise<Line> {
  const money = await milestoneMoney(sql, { creatorId, name, now });
  const plain = (line: string, action: Line['action'] = null): Line => ({
    line,
    money: null,
    action,
  });
  switch (name) {
    case 'code':
      return plain('It works on every game.');
    case 'link_live':
      return plain('Someone came through it for the first time.');
    case 'invites':
      return plain(`Know a streamer who’d like this? ${invitePitch()}`, {
        href: '/dashboard/invite',
        label: 'Invite a streamer',
      });
    case 'first_sale':
      return money?.clearsAt
        ? {
            line: `is pending and clears on ${formatDate(money.clearsAt, dates)}.`,
            ...{ money: { cents: money.cents }, action: null },
          }
        : plain('Someone bought a game with your code.');
    case 'first_sale_cleared':
      return money
        ? { line: 'is yours. GG.', money: { cents: money.cents }, action: null }
        : plain('GG.');
    case 'first_payout':
      return money
        ? { line: 'is on its way to your bank.', money: { cents: money.cents }, action: null }
        : plain('It’s on its way to your bank.');
    case 'proven_seller':
      return plain('Your perks are open: early builds, and a place under “Live now”.', {
        href: `/dashboard/tools#${PERKS_ID}`,
        label: 'See your perks',
      });
  }
}

/**
 * The one card for what a streamer has reached and not seen yet; null when there is nothing. Several
 * at once are one card with their count, and no amounts (design 7.2). `hide` keeps an amount back
 * while streamer-safe mode is on (8.1).
 */
export async function milestoneCard(
  sql: postgres.Sql,
  {
    creatorId,
    now,
    dates,
    hide,
  }: {
    creatorId: string;
    now: Date;
    dates: DateContext;
    hide: (cents: bigint) => bigint | null;
  },
): Promise<MilestoneCardView | null> {
  // The first that they reached comes first.
  const fresh = (await creatorMilestones(sql, creatorId)).filter((one) => one.fresh).reverse();
  const names = fresh.map(({ name }) => name);
  const [only] = names;
  if (!only) return null;
  if (names.length === 1) {
    const { money, ...line } = await lineOf(sql, { creatorId, name: only, now, dates });
    return {
      ...{ names, title: `${TITLES[only]}.`, ...line },
      money: money && { cents: money.cents === null ? null : hide(money.cents) },
    };
  }
  return {
    names,
    title: `${names.length} at once.`,
    line: names.map((name) => `${TITLES[name]}.`).join(' '),
    money: null,
    action: { href: `/dashboard#${UNLOCKS_ID}`, label: 'See your unlocks' },
  };
}

const shown = z.strictObject({ names: z.array(z.enum(MILESTONES)).min(1).max(MILESTONES.length) });

/** What `POST /dashboard/milestones/shown` takes. */
export type MilestonesShownBody = z.infer<typeof shown>;

/** Notes that the card of these was on the screen of the creator who is signed in. */
export function milestonesShownRoute(
  getDeps: () => { sql: postgres.Sql; sessions: SessionStore; clock?: () => Date } = () => ({
    sql: webSql(),
    sessions: webSessionStore(),
  }),
) {
  return async (request: Request): Promise<Response> => {
    const { sql, sessions, clock = () => new Date() } = getDeps();
    const creator = await currentCreator(request.headers, { sql, sessions });
    if (!creator) {
      return errorResponse(request, 401, 'signed_out', 'You’re signed out. Sign in again.');
    }
    const body = await readJsonBody(request, 1024);
    if (!body.ok) return body.response;
    const parsed = shown.safeParse(body.value);
    if (!parsed.success) {
      return errorResponse(request, 400, 'invalid_request', 'The request is malformed.');
    }
    await markMilestonesShown(sql, creator.creatorId, parsed.data.names, clock());
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  };
}
