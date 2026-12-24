import {
  DASHBOARD_DEFAULTS,
  dashboardSettings,
  isCreatorLive,
  type DashboardSettings,
} from '@sp/db';
import { JOIN_PATH } from '@sp/domain';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { cache } from 'react';

import { currentCreator, type CurrentCreator } from './creator';
import { webSql } from './db';
import { CHANNEL_CHECK_PATH, TERMS_PATH } from './join';

/** A creator who has finished signing up: they have a code. */
export type DashboardCreator = CurrentCreator & { code: string };

/** The creator the request comes from, whatever step they are at; read once per request. */
const requestCreator = cache(async () => currentCreator(await headers()));

/**
 * The creator a dashboard page is for, read once per request. Someone who has not finished signing
 * up goes back to the step they are at: signed out, to `/join`; without a proved channel, to its
 * check; never having agreed to the terms, to those. A creator who agreed to an earlier version
 * carries on: a new version asks at the next sign-in (plan 9.1), not in the middle of a visit.
 */
export const dashboardCreator = cache(async (): Promise<DashboardCreator> => {
  const creator = await requestCreator();
  if (!creator) redirect(JOIN_PATH);
  if (creator.code === null) redirect(CHANNEL_CHECK_PATH);
  if (creator.agreedTerms.length === 0) redirect(TERMS_PATH);
  return { ...creator, code: creator.code };
});

/** What the frame around every dashboard page needs to know. */
export interface DashboardFrameState {
  settings: DashboardSettings;
  /** We see them live, or maybe live on YouTube (plan 10.1, 10.2). */
  live: boolean;
}

/** The creator's settings and whether they are live; the defaults for a visitor. */
export const dashboardFrame = cache(async (): Promise<DashboardFrameState> => {
  const creator = await requestCreator();
  if (!creator) return { settings: { ...DASHBOARD_DEFAULTS }, live: false };
  const [settings, live] = await Promise.all([
    dashboardSettings(webSql(), creator.creatorId),
    isCreatorLive(webSql(), creator.creatorId, new Date()),
  ]);
  return { settings, live };
});

/**
 * Keeps a private value back while streamer-safe mode is on (design 8.1): an amount, a payout
 * detail, the account email. The component shows the mask for `null` (`Money`, `PrivateText`).
 * Masking there alone would leave the value in the page's source, where Next.js writes everything
 * a page passes on to the browser.
 */
export const hidePrivate = cache(async (): Promise<<T>(value: T) => T | null> => {
  const { settings } = await dashboardFrame();
  return settings.streamerSafe ? () => null : (value) => value;
});
