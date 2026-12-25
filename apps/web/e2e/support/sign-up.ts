import { randomInt } from 'node:crypto';

import { expect, type Page } from '@playwright/test';

import { e2eState } from './db';
import type { MockChannel, MockVideo } from './mock-youtube';

/** Signing up in the browser, against the local stand-ins for Twitch, Google and YouTube. */

export interface TwitchPerson {
  id: string;
  login: string;
  email: string;
}

/** A Twitch account no other check signs in with. */
export function twitchPerson(login?: string): TwitchPerson {
  const n = randomInt(1_000_000_000);
  const name = login ?? `streams_${n}`;
  return { id: String(100_000 + n), login: name, email: `${name}.${n}@example.test` };
}

/** From `/join`, through Twitch's consent. It ends wherever the site takes them next. */
export async function signInWithTwitch(page: Page, who: TwitchPerson): Promise<void> {
  await page.goto('/join');
  await throughTwitch(page, who);
}

/** From any page with the button, through Twitch's consent; `there` looks around at Twitch. */
export async function throughTwitch(
  page: Page,
  who: TwitchPerson,
  there?: () => Promise<void>,
): Promise<void> {
  await page.getByRole('button', { name: 'Sign in with Twitch' }).click();
  await page.waitForURL(`${e2eState().twitchOrigin}/oauth2/authorize?**`);
  await there?.();
  await page.getByLabel('Twitch ID').fill(who.id);
  await page.getByLabel('Login').fill(who.login);
  await page.getByLabel('Display name').fill(who.login);
  await page.getByLabel('Email').fill(who.email);
  await page.getByRole('button', { name: 'Authorize' }).click();
}

export interface GooglePerson {
  sub: string;
  email: string;
}

/** A Google account no other check signs in with. */
export function googlePerson(): GooglePerson {
  const n = randomInt(1_000_000_000);
  return { sub: `3${String(n).padStart(20, '0')}`, email: `tubes.${n}@example.test` };
}

/** From `/join`, through Google's consent. */
export async function signInWithGoogle(page: Page, who: GooglePerson): Promise<void> {
  await page.goto('/join');
  await throughGoogle(page, who);
}

/** From any page with the button, through Google's consent. */
export async function throughGoogle(page: Page, who: GooglePerson): Promise<void> {
  await page.getByRole('button', { name: 'Sign in with Google' }).click();
  await page.waitForURL(`${e2eState().googleOrigin}/o/oauth2/v2/auth?**`);
  await page.getByLabel('Google ID').fill(who.sub);
  await page.getByLabel('Email').fill(who.email);
  await page.getByRole('button', { name: 'Continue' }).click();
}

/** A channel no other check uses. */
export function newChannel(over: Partial<MockChannel> = {}): MockChannel {
  const n = randomInt(1_000_000_000);
  return {
    id: `UC${String(n).padStart(22, '0')}`,
    title: `Tuber ${n}`,
    handle: `tuber${n}`,
    description: 'Horror, mostly. New videos on Fridays.',
    ...over,
  };
}

/** Puts a channel on the stand-in, or changes it, as its owner would in YouTube Studio. */
export async function onYouTube(channel: MockChannel): Promise<void> {
  const response = await fetch(`${e2eState().youtubeOrigin}/__mock/channel`, {
    method: 'POST',
    body: new URLSearchParams({ ...channel }),
  });
  expect(response.status).toBe(200);
}

/** Puts a video there. */
export async function videoOnYouTube(video: MockVideo): Promise<void> {
  const response = await fetch(`${e2eState().youtubeOrigin}/__mock/video`, {
    method: 'POST',
    body: new URLSearchParams({ ...video }),
  });
  expect(response.status).toBe(200);
}
