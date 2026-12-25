import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { DEVICE_CODE_RETENTION_HOURS } from './game-api';
import {
  BACKUP_DAYS,
  CLOSED_ACCOUNT_DAYS,
  RETENTION_DAYS,
  YOUTUBE_REFRESH_DAYS,
} from './retention';

const legal = (name: string) =>
  readFileSync(
    fileURLToPath(new URL(`../../../content/legal/${name}.md`, import.meta.url)),
    'utf8',
  );
const policy = legal('privacy');

/** The rows of the policy's tables: their section, what the data is, and how long it is kept. */
const rows = policy.split(/^## /m).flatMap((section) =>
  section
    .split('\n')
    .filter((line) => line.startsWith('| '))
    .map((line) => line.split('|').map((cell) => cell.trim()))
    .map((cells) => ({
      section: Number.parseInt(section, 10),
      data: cells[1] ?? '',
      kept: cells.at(-2) ?? '',
    })),
);

/** The text of a clause, such as "7.11". */
const clause = (text: string, number: string) =>
  text.split('\n').find((line) => line.startsWith(`**${number}** `)) ?? '';

/** A period as the policy writes it: in days, but for those that it counts in months. */
const MONTHS: Readonly<Record<number, number>> = { 365: 12, 393: 13, 730: 24 };
const inWords = (days: number) => (MONTHS[days] ? `${MONTHS[days]} months` : `${days} days`);

type Promise =
  /** A row of a table: its section, how it starts, and words of its last cell. */
  | readonly [section: number, data: string, words: string]
  /** A clause of the policy, or of the Creator Terms, and words in it. */
  | readonly [document: 'privacy' | 'creator', clause: string, words: string];

/** What we promise about each period; `{}` is the period itself. */
const PROMISED: Record<keyof typeof RETENTION_DAYS, readonly Promise[]> = {
  visits: [[4, 'A visit through a Creator', '{}. After that we keep totals with no IP hash']],
  crashReports: [[9, 'Crash reports: the version, platform, install ID', '{}']],
  youTube: [
    [7, 'Your YouTube channel: its ID, its name', 'Refreshed or deleted within {}'],
    [7, 'Facts about your channel', 'YouTube facts are refreshed or deleted within {}'],
    [7, 'Streams and videos of our Games', 'Videos: refreshed or deleted within {}'],
  ],
  notices: [
    [6, 'Notices that an email bounced', '{} after we handle the notice'],
    [7, 'Notices from Twitch and YouTube', '{} after we handle the notice'],
  ],
  sessions: [
    [7, 'Your signed-in sessions', '{} after the session ends'],
    [8, 'Your signed-in sessions', '{} after the session ends'],
  ],
  channelChecks: [[7, 'A channel check you started', 'Until you finish it, or {}']],
  sightings: [[7, 'Dashboard sightings', '{}']],
  unconfirmedSignups: [[5, 'Your email address and its simplified form', 'Not confirmed: {}.']],
  launchSignups: [
    [5, 'Your email address and its simplified form', 'until {} after the launch email'],
    [5, 'The emails we sent you', 'Until {} after the launch email'],
  ],
  signupNetworks: [[5, 'A keyed hash of your IP address', '{}']],
  leads: [
    [6, 'Your email address and its simplified form', 'Until {} after our last email to you.'],
  ],
  replies: [
    [6, 'Your replies', '{} after we get the reply'],
    [7, 'Your replies and messages to us', '{} after we get them'],
  ],
  support: [[8, 'Your messages to support', '{} after the last message']],
  unfinishedSignups: [
    ['privacy', '7.11', 'and your Twitch or Google account ID after {}.'],
    [
      'creator',
      '1.8',
      'If you do not press "I agree" within {} of signing in, we delete your account.',
    ],
  ],
  reviewAccounts: [['privacy', '8.8', 'we delete your email address {} later.']],
  queueItems: [['privacy', '20.8', 'stays with its evidence for {} after the decision']],
  accountCases: [['privacy', '20.8', 'stays with its evidence for {} after the decision']],
  closedCounts: [['privacy', '20.6', 'When a Creator account closes, we keep both for {}.']],
  orderNetworks: [[8, 'A keyed hash of your IP address, at checkout', '{} after the Order']],
  orderTraces: [
    [8, 'A hash of your device ID, at checkout', '{} after the Order'],
    [8, 'The country your IP address points to, at checkout', '{} after the Order'],
    [8, 'Card fingerprint', '{} after the Order'],
  ],
  paymentMessages: [[8, 'Payment messages from Stripe', '{} after we handle the message']],
  downloads: [[8, 'Your downloads', '{} after the download']],
  playSessions: [[9, 'Play sessions', '{} after the session. After that we keep only your total']],
  goneGames: [
    [9, 'Install ID', '{} after you no longer have it'],
    [9, 'Your devices', '{} after you no longer have it'],
    [9, 'Licence records', '{} after you no longer have it'],
    [9, 'In a Creator copy only: chapters', '{} after you no longer have it'],
    [9, 'Play sessions', 'and {} after you no longer have it'],
  ],
};

describe('how long things are kept (plan 10.6, 17.2, P20)', () => {
  it.each(Object.entries(PROMISED))('is what our legal texts promise for %s', (name, promises) => {
    const period = inWords(RETENTION_DAYS[name as keyof typeof RETENTION_DAYS]);
    expect(promises.length).toBeGreaterThan(0);
    for (const [where, what, words] of promises) {
      const promised = words.replace('{}', period);
      if (typeof where === 'number') {
        const found = rows.filter((row) => row.section === where && row.data.startsWith(what));
        expect(found).toHaveLength(1);
        expect(found[0]?.kept).toContain(promised);
      } else {
        expect(clause(where === 'privacy' ? policy : legal(where), what)).toContain(promised);
      }
    }
  });

  it('is what the rule of the crash-logs bucket says, for everything in it', () => {
    const file = fileURLToPath(
      new URL('../../../infra/crash-logs-lifecycle.json', import.meta.url),
    );
    const { Rules } = JSON.parse(readFileSync(file, 'utf8')) as { Rules: object[] };
    expect(Rules).toEqual([
      {
        ID: expect.any(String) as string,
        Prefix: '',
        Status: 'Enabled',
        Expiration: { Days: RETENTION_DAYS.crashReports },
      },
    ]);
  });

  it('finishes a closed account some days before the policy says it is', () => {
    expect(clause(policy, '23.1')).toContain('We finish deleting within 30 days');
    expect(clause(policy, '23.1')).toContain('We delete it within 30 days after that');
    expect(CLOSED_ACCOUNT_DAYS).toBeLessThanOrEqual(27);
  });

  it('forgets an activation long before the policy says so', () => {
    const [row] = rows.filter(
      ({ section, data }) => section === 9 && data.startsWith('Activation'),
    );
    expect(row?.kept).toBe('30 days after the code expires');
    expect(DEVICE_CODE_RETENTION_HOURS / 24).toBeLessThan(30);
  });

  it('keeps a backup for no longer than the policy says', () => {
    expect(clause(policy, '20.3')).toContain(`can stay in a backup for up to ${BACKUP_DAYS} days`);
  });

  it('leaves YouTube more than a week to answer before its data goes', () => {
    expect(RETENTION_DAYS.youTube - YOUTUBE_REFRESH_DAYS).toBeGreaterThan(7);
  });
});
