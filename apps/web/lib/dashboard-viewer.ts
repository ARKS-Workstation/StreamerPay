import { JOIN_PATH } from '@sp/domain';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { cache } from 'react';

import { currentCreator, type CurrentCreator } from './creator';
import { CHANNEL_CHECK_PATH, TERMS_PATH } from './join';

/** A creator who has finished signing up: they have a code. */
export type DashboardCreator = CurrentCreator & { code: string };

/**
 * The creator a dashboard page is for, read once per request. Someone who has not finished signing
 * up goes back to the step they are at: signed out, to `/join`; without a proved channel, to its
 * check; never having agreed to the terms, to those. A creator who agreed to an earlier version
 * carries on: a new version asks at the next sign-in (plan 9.1), not in the middle of a visit.
 */
export const dashboardCreator = cache(async (): Promise<DashboardCreator> => {
  const creator = await currentCreator(await headers());
  if (!creator) redirect(JOIN_PATH);
  if (creator.code === null) redirect(CHANNEL_CHECK_PATH);
  if (creator.agreedTerms.length === 0) redirect(TERMS_PATH);
  return { ...creator, code: creator.code };
});
