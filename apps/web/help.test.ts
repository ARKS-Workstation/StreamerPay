import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { terms } from '@sp/config';
import { copyProblems } from '@sp/ui';
import { describe, expect, it } from 'vitest';

import {
  checkHelpPages,
  HELP_GROUPS,
  HELP_NAMES,
  helpLinks,
  helpPage,
  helpPages,
  helpValues,
  NOT_THERE_YET,
  parseHelpPage,
  plainLines,
  REQUIREMENTS_SLOT,
  type HelpName,
} from './lib/help';
import { HELP_SEARCH, sameWord, searchHelp, wordsOf } from './lib/help-search';

const content = join(import.meta.dirname, '..', '..', 'content', 'help');
const source = (name: HelpName) => readFileSync(join(content, `${name}.md`), 'utf8');

/** A page with this text under its settings. */
const page = (body: string, name = 'refunds') =>
  parseHelpPage(
    'refunds',
    `---\npage: ${name}\ntitle: It's a page\nsummary: Short.\n---\n\n${body}\n`,
  );
/** Everything a page says, a line for each block's piece. */
const said = (name: HelpName): string[] => {
  const values = helpValues();
  const found = helpPage(name);
  return (found?.sections ?? []).flatMap((s) => s.blocks.flatMap((b) => plainLines(b, values)));
};

describe('reading a help page (M2.27)', () => {
  it('reads steps, search words, lists, links and slots, section by section', () => {
    const read = page(
      [
        "## You're at the first section",
        '',
        '> [SEARCH] start, begin',
        '',
        '1. Open [your library](/library)',
        '   and wait.',
        '2. Press **Download**.',
        '',
        'Within {{refund.days}}:',
        '',
        '- one thing;',
        '- another.',
        '',
        '## Second',
        '',
        'More.',
      ].join('\n'),
    );
    expect(read).toMatchObject({ name: 'refunds', title: 'It’s a page', slots: ['refund.days'] });
    expect(read.sections.map(({ id, title, search }) => ({ id, title, search }))).toEqual([
      {
        id: 'youre-at-the-first-section',
        title: 'You’re at the first section',
        search: 'start, begin',
      },
      { id: 'second', title: 'Second', search: undefined },
    ]);
    const [first] = read.sections;
    expect(first?.blocks.map((block) => block.kind)).toEqual(['steps', 'paragraph', 'list']);
    const lines = first?.blocks.flatMap((block) => plainLines(block, helpValues()));
    expect(lines).toEqual([
      'Open your library and wait.',
      'Press Download.',
      'Within 14 days:',
      'one thing;',
      'another.',
    ]);
    expect(helpLinks(read)).toEqual(['/library']);
  });

  it.each([
    ['A line first.\n\n## One\n\nText.', 'all text stands under a ## heading'],
    ['## One\n\nText.\n\n## Two', 'nothing stands under "Two"'],
    ['', 'nothing stands under ""'],
    ['## One\n\n1. First.\n3. Third.', 'step 3 is not in its place'],
    ['## One\n\n2. Second.', 'step 2 is not in its place'],
    ['## One\n\n> [SEARCH] a\n\n> [SEARCH] b\n\nText.', 'search words stand once'],
    ['> [SEARCH] a\n\n## One\n\nText.', 'search words stand once, inside a section'],
    ['## One\n\n> [LAWYER] Is it?\n\nText.', 'the words to find a section by start with'],
    ['## One\n\n> A quote.\n\nText.', 'the words to find a section by start with'],
    ['## One\n\nText.\n\n## One\n\nText.', 'two sections are called one'],
    ['## One\n\nA <b>tag</b>.', 'only bold, links and slots'],
  ])('refuses %j, naming the line', (body, message) => {
    expect(() => page(body)).toThrow(message);
    expect(() => page(body)).toThrow(/^refunds\.md:\d+: /);
  });

  it('refuses a file under another name, and a link or slot that leads nowhere', () => {
    expect(() => page('## One\n\nText.', 'refund')).toThrow('is page: refunds');
    const checked = (text: string) => () => checkHelpPages([page(`## One\n\n${text}`)]);
    expect(checked('See [this](/help/refunds#one) and [that](/terms/buyer#s12).')).not.toThrow();
    expect(checked('See [this](/help/refund).')).toThrow('/help/refund is no help page');
    expect(checked('[Write](/help/contact), or [so](/help/contact/not-working).')).not.toThrow();
    expect(checked('[Write](/help/contact/broken).')).toThrow('/help/contact/broken is no help');
    expect(checked('See [this](/help/refunds#two).')).toThrow('leads to nothing on that page');
    expect(checked('See [this](/terms/buyer#s99).')).toThrow('leads to nothing on that page');
    expect(checked('See [this](/refund-policy#c99-1).')).toThrow('leads to nothing on that page');
    expect(checked('Within {{refund.day}}.')).toThrow(
      'no slot of the help pages is called refund.day',
    );
  });
});

describe('the pages in content/help (plan 14.1)', () => {
  it('are all there, in one group each, and every link and slot in them leads somewhere', () => {
    checkHelpPages();
    const files = readdirSync(content).map((file) => file.replace(/\.md$/, ''));
    expect([...HELP_NAMES].sort()).toEqual(files.sort());
    expect(new Set(HELP_NAMES).size).toBe(HELP_GROUPS.flatMap((group) => group.names).length);
    // The five that the plan asks for.
    expect(HELP_NAMES).toEqual(
      expect.arrayContaining([
        'downloads',
        'activation',
        'devices',
        'refunds',
        'system-requirements',
      ]),
    );
    for (const { name, title, summary, sections } of helpPages()) {
      expect(title.length, name).toBeLessThanOrEqual(32);
      expect(summary.length, name).toBeLessThanOrEqual(100);
      // Enough for "On this page", and each can be found by other words than its own.
      expect(sections.length, name).toBeGreaterThan(3);
      for (const section of sections) {
        expect(section.search ?? '', `${name}: ${section.title}`).toMatch(/^[^,]+(, [^,]+){2,}$/);
        expect(section.title.length, section.title).toBeLessThanOrEqual(44);
      }
    }
  });

  it('take every number from the settings that the code runs on', () => {
    for (const name of HELP_NAMES) {
      const lines = source(name)
        .split('\n')
        // The words to search by are never shown, and "1." is a step.
        .filter((line) => !line.startsWith('> [SEARCH]'))
        .map((line) => line.replace(/^\d+\. /, '').replace(/\]\([^)]*\)/g, ']'))
        .join('\n');
      // Section 7 of a legal text is an address, which is checked as one.
      expect(lines.replace(/\[[Ss]ection \d+ of/g, '['), name).not.toMatch(/\d/);
      expect(lines, name).not.toMatch(
        /\b(two|three|four|five|six|seven|eight|nine|ten|twelve|fourteen|thirty|sixty|ninety)\s+(second|minute|hour|day|week|month|year|device|time|letter|tr|buyer|sale)/i,
      );
    }
    const used = new Set(helpPages().flatMap((one) => one.slots));
    const known = [...helpValues().keys(), REQUIREMENTS_SLOT];
    expect([...used].sort()).toEqual(known.sort());
  });

  it('say the rules as the owners set them', () => {
    const rule = said('refunds').slice(0, 3);
    expect(rule).toEqual([
      'You get a full refund, for any reason or none, if both of these are true:',
      'you ask within 14 days of your payment;',
      'you’ve played the game for less than 2 hours.',
    ]);
    expect(said('devices')).toContain('Each game can be active on up to 3 devices at a time.');
    expect(said('activation').join(' ')).toContain(
      'An activated computer can play for 30 days without internet.',
    );
    expect(said('downloads').join(' ')).toContain('can be downloaded 10 times in 6 hours');
    expect(said('creator-codes').join(' ')).toContain(
      'The streamer gets 30% of each sale after sales tax and card fees, and 50% of each of their first 5.',
    );
  });

  it('follow a change of the terms, and refuse one that a page could not say', () => {
    const with_ = (over: Partial<(typeof terms.games)[number]>[]) => ({
      ...terms,
      games: terms.games.map((game, at) => ({ ...game, ...over[at] })),
    });
    const all = { refund_window_days: 30, refund_max_play_minutes: 90 };
    const changed = helpValues(with_([all, all, all]));
    expect(changed.get('refund.days')).toBe('30 days');
    expect(changed.get('refund.play')).toBe('90 minutes');
    const hour = { refund_window_days: 1, refund_max_play_minutes: 60 };
    const least = helpValues(with_([hour, hour, hour]));
    expect([least.get('refund.days'), least.get('refund.play')]).toEqual(['1 day', '1 hour']);
    expect(() => helpValues(with_([{ refund_window_days: 30 }]))).toThrow(
      'different refund windows',
    );
    expect(() => helpValues(with_([{ refund_max_play_minutes: 90 }]))).toThrow(
      'different playtime',
    );
  });

  it('keep to our words', () => {
    for (const name of HELP_NAMES) {
      const found = helpPage(name);
      const lines = [found?.title ?? '', found?.summary ?? '', ...said(name)];
      for (const line of lines) {
        expect({ line, problems: copyProblems(line) }).toEqual({ line, problems: [] });
        // Design 9: no exclamation marks, and what a buyer has is "your games".
        expect(line).not.toMatch(/!|\b(entitlement|licen[cs]e key|valued|gamers)\b/i);
      }
    }
  });

  /** Every page of the site, as a pattern of its address. */
  const routes = readdirSync(join(import.meta.dirname, 'app'), {
    recursive: true,
    encoding: 'utf8',
  })
    .filter((file) => /(^|\/)page\.tsx$/.test(file))
    .map((file) => {
      const parts = file.split('/').slice(0, -1);
      const path = parts
        .filter((part) => !part.startsWith('('))
        .map((part) => {
          if (part.startsWith('[[')) return '(?:/.*)?';
          return `/${part.startsWith('[') ? '[^/]+' : part}`;
        });
      return new RegExp(`^${path.join('') || '/'}$`);
    });

  it('lead only to pages that are there, or to a person until they are', () => {
    const links = new Set(
      HELP_NAMES.flatMap((name) => helpLinks(parseHelpPage(name, source(name)))),
    );
    const shown = new Set(helpPages().flatMap(helpLinks));
    for (const link of links) {
      const path = link.split('#')[0] ?? '';
      const there = routes.some((route) => route.test(path));
      expect(there || path in NOT_THERE_YET, link).toBe(true);
      expect(shown.has(link), link).toBe(!(link in NOT_THERE_YET));
    }
    // Each line of the table goes once its page is built: see the task's own page for its address.
    const tracker = readFileSync(
      join(import.meta.dirname, '..', '..', 'docs', 'PROGRESS.md'),
      'utf8',
    );
    for (const [path, { task, until }] of Object.entries(NOT_THERE_YET)) {
      expect(links.has(path), path).toBe(true);
      expect(
        routes.some((route) => route.test(path)),
        `${path} is built: remove its line`,
      ).toBe(false);
      expect(tracker, `${task} is done: remove its line`).toContain(`- [ ] **${task}** `);
      expect(routes.some((route) => route.test(until))).toBe(true);
    }
  });
});

describe('the search of the help pages (design 7.3)', () => {
  const found = (query: string) => searchHelp(query).map((find) => find.href.replace('/help/', ''));

  it.each([
    ['how do i download my game', 'downloads#download-your-game'],
    ['download link expired', 'downloads#the-download-stops-or-the-link-doesnt-work'],
    ['my download keeps failing', 'downloads#the-download-stops-or-the-link-doesnt-work'],
    ['is it a virus', 'downloads#your-computer-warns-you-about-the-file'],
    ['reinstall', 'downloads#download-it-again-or-on-a-new-computer'],
    ['uninstall', 'downloads#remove-a-game-from-your-computer'],
    ['game missing from library', 'downloads#a-game-isnt-in-your-library'],
    ['update', 'downloads#update-a-game'],
    ['save files', 'downloads#your-saved-games'],
    ['how do i activate', 'activation#activate-a-computer'],
    ['activation code', 'activation#activate-a-computer'],
    ['code expired', 'activation#the-code-has-expired-or-doesnt-work'],
    ['someone asked me to type a code', 'activation#someone-sent-you-a-code'],
    ['Can I play offline?', 'activation#play-without-internet'],
    ['how many devices can i use', 'devices#how-many-devices-you-can-have'],
    ['it says too many devices', 'devices#make-room-for-another-device'],
    ['new computer', 'devices#a-new-sold-or-stolen-computer'],
    ['my laptop was stolen', 'devices#a-new-sold-or-stolen-computer'],
    ['share with my brother', 'devices#family-and-friends'],
    ['REFUND', 'refunds#when-you-get-a-refund'],
    ['i want my money back', 'refunds#when-you-get-a-refund'],
    ['refund after 3 weeks', 'refunds#past-the-limits'],
    ['refund denied', 'refunds#past-the-limits'],
    ['how long does a refund take', 'refunds#when-the-money-arrives'],
    ['my refund has not arrived', 'refunds#when-the-money-arrives'],
    ['refund to another card', 'refunds#when-the-money-arrives'],
    ['chargeback', 'refunds#if-you-dispute-the-payment-with-your-bank'],
    ['charged twice', 'refunds#you-paid-twice-or-dont-know-a-payment'],
    ['can i run it', 'system-requirements#what-each-game-needs'],
    ['will it run on a mac', 'system-requirements#mac-linux-consoles-and-phones'],
    ['steam deck', 'system-requirements#mac-linux-consoles-and-phones'],
    ['the game crashes', 'game-doesnt-work#try-these-first'],
    ['won’t start', 'game-doesnt-work#try-these-first'],
    ['what is in a crash log', 'game-doesnt-work#what-a-crash-log-is'],
    ['epilepsy', 'game-doesnt-work#flashing-lights-and-feeling-unwell'],
    ['do i need an account', 'buying#how-to-buy'],
    ['paypal', 'buying#how-you-can-pay'],
    ['card declined', 'buying#your-card-was-declined'],
    ['invoice', 'buying#your-receipt-and-order-id'],
    ['why was i charged tax', 'buying#prices-and-tax'],
    ['price dropped after i bought', 'buying#prices-and-tax'],
    ['gift for a friend', 'buying#gifts-and-keys'],
    ['steam key', 'buying#gifts-and-keys'],
    ['my son bought a game', 'buying#how-old-you-have-to-be'],
    ['is it scary', 'buying#whats-in-a-game'],
    ['controller', 'buying#languages-controllers-and-multiplayer'],
    ['when does it come out', 'buying#before-a-game-is-out'],
    ['where do i enter a creator code', 'creator-codes#use-a-code'],
    ['forgot the code', 'creator-codes#you-forgot-to-use-a-code'],
    ['how much does the streamer get', 'creator-codes#what-the-streamer-gets'],
    ['does the streamer see my name', 'creator-codes#what-the-streamer-sees'],
    ['forgot password', 'account#sign-in'],
    ['did not get the sign-in code', 'account#the-sign-in-code-doesnt-arrive'],
    ['change my email', 'account#change-your-email-address'],
    ['delete my account', 'account#delete-your-account'],
    ['export my data', 'account#get-a-copy-of-your-data'],
    ['what data does the game send', 'account#what-a-game-sends-us'],
    ['unsubscribe', 'account#emails-from-us'],
    ['talk to a human', 'support#write-to-a-person'],
    ['complaint', 'support#if-youre-not-happy-with-our-answer'],
    ['can i stream the game on twitch', 'streaming#you-may-stream-and-record-them'],
    ['dmca', 'streaming#your-video-was-claimed-muted-or-blocked'],
    ['when do i get paid', 'streamers#when-youre-paid'],
  ])('answers "%s" first with the section on it', (query, section) => {
    expect(found(query)[0]).toBe(section);
  });

  it('gives at most eight answers, each a section that is there, with a line of it', () => {
    const places = new Set(
      helpPages().flatMap((one) => one.sections.map((s) => `${one.name}#${s.id}`)),
    );
    for (const query of ['game', 'refund', 'code', 'account', 'computer']) {
      const finds = searchHelp(query);
      expect(finds.length, query).toBeGreaterThan(1);
      expect(finds.length, query).toBeLessThanOrEqual(HELP_SEARCH.finds);
      for (const find of finds) {
        expect(places.has(find.href.replace('/help/', '')), find.href).toBe(true);
        expect(said(find.page).join(' '), find.excerpt).toContain(
          find.excerpt.replace(/…$/, '').split(': ').at(-1),
        );
        expect(find.excerpt.length).toBeLessThanOrEqual(HELP_SEARCH.excerpt + 1);
      }
    }
  });

  it('leaves out what is far behind the best, and shows the line that fits', () => {
    // "Steam" alone is in what people look for keys by.
    expect(found('steam deck')).toEqual(['system-requirements#mac-linux-consoles-and-phones']);
    const [stolen] = searchHelp('stolen laptop');
    expect(stolen?.excerpt).toBe('Lost or stolen: remove it as soon as you can.');
    // A line that is too long ends at a word.
    const limits = searchHelp('keeps crashing').find((one) => one.title === 'Past the limits');
    expect(limits?.excerpt).toMatch(
      /^You find both behind Request refund: The game doesn’t work, .* \w+…$/,
    );
    expect(limits?.excerpt.length).toBeGreaterThan(HELP_SEARCH.excerpt - 20);
  });

  it('finds nothing for words that no page has, or that every question has', () => {
    for (const query of [
      '',
      '   ',
      'the',
      'how do i',
      'xyzzy',
      '%',
      '<script>',
      '🎮',
      'constructor',
      'x'.repeat(5_000),
    ]) {
      expect(searchHelp(query), query.slice(0, 20)).toEqual([]);
    }
    // What stands past the field's length is not read.
    expect(searchHelp(`${' '.repeat(HELP_SEARCH.maxLength)}refund`)).toEqual([]);
  });

  it('knows the forms of a word from another word', () => {
    expect(wordsOf('Can’t my café’s PC run it?')).toEqual([
      'cant',
      'my',
      'cafes',
      'pc',
      'run',
      'it',
    ]);
    for (const [a, b] of [
      ['crash', 'crashes'],
      ['crash', 'crashing'],
      ['activate', 'activation'],
      ['refund', 'refunded'],
      ['device', 'devices'],
      ['install', 'installation'],
      ['pay', 'pay'],
      ['key', 'keys'],
    ] as const) {
      expect(sameWord(a, b), `${a} ${b}`).toBe(true);
      expect(sameWord(b, a), `${b} ${a}`).toBe(true);
    }
    for (const [a, b] of [
      ['play', 'place'],
      ['pay', 'paypal'],
      ['mac', 'machine'],
      ['code', 'coming'],
      ['card', 'care'],
      ['game', 'gave'],
    ] as const) {
      expect(sameWord(a, b), `${a} ${b}`).toBe(false);
    }
  });
});
