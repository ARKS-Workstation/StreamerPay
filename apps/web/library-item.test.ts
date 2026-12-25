import type { LibraryBuild, LibraryGame } from '@sp/db';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { LibraryItem } from './library-ui/library-item';

/** What a game in the library says (design 7.2 Library item), without a browser. */

const build = (channel: LibraryBuild['channel'], version: string) => ({
  ...{ platform: 'windows' as const, channel, version, sizeBytes: 2_100_000_000 },
  licenceId: `licence of ${channel}`,
});

const GAME: LibraryGame = {
  slug: 'horror',
  title: 'The Long Dark Hall',
  capsule: null,
  state: 'ready',
  kind: 'purchase',
  builds: [build('stable', '1.1.0')],
  devices: [],
  placesTaken: 2,
  endsWithdrawal: false,
  playtestEndsAt: null,
  order: { id: 'order', paidAt: new Date('2027-01-05T12:00:00Z') },
  endedAt: null,
};

/** The item as it reads, and its page. */
function item(game: Partial<LibraryGame>): { html: string; text: string } {
  const html = renderToStaticMarkup(
    createElement(LibraryItem, {
      game: { ...GAME, ...game },
      refund: null,
      system: 'windows',
      dates: { locale: 'en-US', timeZone: 'UTC', now: new Date('2027-02-01T12:00:00Z') },
    }),
  );
  const text = html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, '’')
    .replace(/\s+/g, ' ')
    .trim();
  return { html, text };
}

describe('a game in the library', () => {
  it('has its download, and how somebody got it', () => {
    const bought = item({});
    expect(bought.text).toContain('Bought on Jan 5');
    expect(bought.text).toContain('Download for Windows');
    expect(bought.text).toContain('Version 1.1.0 · 2.1 GB');
    expect(bought.text).toContain('Devices: 2 of 3');
    expect(bought.html).toContain('href="/library/devices#horror"');
    expect(item({ kind: 'creator', order: null }).text).toContain('Your free creator copy');
    expect(item({ kind: 'review', order: null }).text).toContain('Your review copy');
  });

  it('says so when there is nothing to download, and only then', () => {
    const nothing = 'There’s nothing to download yet.';
    expect(item({ builds: [] }).text).toContain(nothing);
    expect(item({}).text).not.toContain(nothing);
    expect(item({ builds: [build('playtest', '0.9.0')] }).text).not.toContain(nothing);
  });

  it('shows a playtester their build, and the day it ends', () => {
    const playtest: Partial<LibraryGame> = {
      ...{ kind: 'playtest', order: null, playtestEndsAt: new Date('2027-03-17T18:00:00Z') },
      builds: [build('playtest', '0.9.0')],
    };
    const { text, html } = item(playtest);
    expect(text).toContain('Your playtest copy, until Mar 17');
    expect(text).toContain('Playtest build Download for Windows Version 0.9.0');
    // The one download there is has the yellow button; beside the game's own it has not.
    const buttons = (page: string) => page.match(/<button[^>]*>/g) ?? [];
    const [alone = ''] = buttons(html);
    const [stable = '', beside = ''] = buttons(
      item({ ...playtest, builds: [build('stable', '1.0.0'), build('playtest', '0.9.0')] }).html,
    );
    expect(alone).toBe(stable);
    expect(beside).not.toBe(stable);
  });

  it('warns of an early build, beside the game’s own', () => {
    const { text } = item({
      ...{ kind: 'creator', order: null },
      builds: [build('stable', '1.1.0'), build('early', '1.2.0-beta.1')],
    });
    expect(text).toContain(
      'Early build It can crash or lose a saved game. Download for Windows Version 1.2.0-beta.1',
    );
    expect(text).toContain('Version 1.1.0');
  });

  it('says in the place of the download why there is none', () => {
    const endedAt = new Date('2027-01-20T12:00:00Z');
    for (const [state, says, devices] of [
      ['on_hold', 'On hold, because the payment is disputed with your bank.', true],
      ['paused', 'We’ve paused this copy, so you can’t download it or add a device.', true],
      ['dispute_lost', 'Your bank gave you the money back on Jan 20', false],
      ['ended', 'This copy ended on Jan 20', false],
    ] as const) {
      const { text } = item({ state, builds: [], endedAt: devices ? null : endedAt });
      expect(text, state).toContain(says);
      expect(text, state).not.toContain('Download');
      expect(text.includes('Devices: '), state).toBe(devices);
    }
  });
});
