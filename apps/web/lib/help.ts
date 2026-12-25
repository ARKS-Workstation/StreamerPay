import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  BUYER_MIN_AGE,
  CHECKOUT_MINUTES,
  CONFIRM_LINK_SECONDS,
  DEVICE_CODE_SECONDS,
  DOWNLOAD_URL_MINUTES,
  DOWNLOADS_PER_LICENCE,
  formatShare,
  GAME_KEPT,
  LICENCE_REFRESH_AFTER_HOURS,
  LICENCE_TOKEN_DAYS,
  MAX_ACTIVE_DEVICES,
  PRICE_TAX_BEHAVIOR,
  REFUND_BANK_DAYS,
  NOTICE_DAYS,
  REFUND_PERSON_DAYS,
  REFUND_REVIEW_DAYS,
  REFUND_RULES,
  RETENTION_DAYS,
  SESSION_POLICIES,
  SIGN_IN_CODE_SECONDS,
  SIGN_IN_CODE_TRIES,
  SUPPORT_DAYS,
  terms as agreedTerms,
  USER_CODE_LENGTH,
  WITHDRAWAL_DAYS,
  type Terms,
} from '@sp/config';
import { LIBRARY_PATH, SUPPORT_TOPICS } from '@sp/domain';
import { formatMoney } from '@sp/ui/format';

import { contentDirectory, LEGAL_NAMES, LEGAL_PLACES, legalTexts } from './legal';
import {
  curly,
  LegalDocumentError,
  linesOf,
  readSettings,
  readText,
  type Block,
  type Inline,
  type Section,
} from './legal-document';
import { CONTACT_PATH, contactPath } from './paths';

/**
 * The help pages (plan 14.1, design 7.3; task M2.27), as `/help` lists them. Each is a file in
 * `content/help/`, read the way the legal texts are. They are also all that the support assistant
 * knows (M2.29), so what no page says, nobody is told. Every number in them is a slot, filled from
 * the settings that the code runs on: a page cannot promise fourteen days while the refund button
 * counts thirty.
 */
export const HELP_GROUPS = [
  {
    title: 'Your games',
    names: ['downloads', 'activation', 'devices', 'system-requirements', 'game-doesnt-work'],
  },
  {
    title: 'Orders and your account',
    names: ['refunds', 'buying', 'creator-codes', 'account', 'support'],
  },
  { title: 'Streaming', names: ['streaming', 'streamers'] },
] as const;

export type HelpName = (typeof HELP_GROUPS)[number]['names'][number];

export const HELP_NAMES: readonly HelpName[] = HELP_GROUPS.flatMap((group) => group.names);

export const HELP_PATH = '/help';

/** A help page's address, or that of a section in it. */
export const helpPath = (name: HelpName, section?: string): string =>
  `${HELP_PATH}/${name}${section ? `#${section}` : ''}`;

export interface HelpPage {
  name: HelpName;
  title: string;
  summary: string;
  sections: Section[];
  /** Every slot the text uses, once each. */
  slots: string[];
}

/**
 * Pages of the site that the texts lead to and that another task builds, with where the link goes
 * until then: to a person. `help.test.ts` fails once the task is done and its line is still here.
 */
export const NOT_THERE_YET: Readonly<Record<string, { task: string; until: string }>> = {
  [LIBRARY_PATH]: { task: 'M2.17', until: CONTACT_PATH },
  '/account': { task: 'M2.32', until: CONTACT_PATH },
};

const SETTINGS = ['page', 'title', 'summary'] as const;

/** Reads one page. An error names the file and the line, as for the legal texts. */
export function parseHelpPage(name: HelpName, source: string): HelpPage {
  const file = `${name}.md`;
  const lines = linesOf(source);
  const { settings, end } = readSettings(file, lines, SETTINGS);
  if (settings.get('page') !== name) throw new LegalDocumentError(file, 1, `is page: ${name}`);
  const { intro, sections, slots } = readText(file, lines, end + 1, { help: true });
  // Each piece of text has an address of its own: a search, an answer and a link can lead to it.
  if (intro.length > 0) {
    throw new LegalDocumentError(file, end + 2, 'all text stands under a ## heading');
  }
  const empty = sections.find((section) => section.blocks.length === 0);
  if (sections.length === 0 || empty) {
    throw new LegalDocumentError(file, end + 2, `nothing stands under "${empty?.title ?? ''}"`);
  }
  return {
    name,
    title: curly(settings.get('title') ?? ''),
    summary: curly(settings.get('summary') ?? ''),
    sections,
    slots,
  };
}

/** The same block with each of its lines changed by `change`. */
function eachLine(block: Block, change: (parts: Inline[]) => Inline[]): Block {
  switch (block.kind) {
    case 'heading':
      return { ...block, title: change(block.title) };
    case 'list':
      return { ...block, items: block.items.map((i) => ({ ...i, text: change(i.text) })) };
    case 'steps':
      return { ...block, items: block.items.map(change) };
    case 'table':
      return { ...block, head: block.head.map(change), rows: block.rows.map((r) => r.map(change)) };
    default:
      return { ...block, text: change(block.text) };
  }
}

/** Every link in a page's text. */
export function helpLinks(page: HelpPage): string[] {
  const links: string[] = [];
  for (const block of page.sections.flatMap((section) => section.blocks)) {
    eachLine(block, (parts) => {
      for (const part of parts) if (part.kind === 'link') links.push(part.href);
      return parts;
    });
  }
  return links;
}

/** Throws on a link into a help page or a legal text that is not there. */
function checkLinks(pages: readonly HelpPage[]): void {
  const legal = legalTexts();
  const places = new Map<string, ReadonlySet<string>>([
    // The way to a person, with what it is about.
    ...[null, ...SUPPORT_TOPICS].map((topic) => [contactPath(topic), new Set<string>()] as const),
    ...pages.map((page) => [helpPath(page.name), new Set(page.sections.map((s) => s.id))] as const),
    ...LEGAL_NAMES.map((name) => {
      const { sections } = legal[name];
      const clauses = sections.flatMap((s) => s.blocks).filter((b) => b.kind === 'clause');
      return [
        LEGAL_PLACES[name].path,
        new Set([...sections, ...clauses].map((s) => s.id)),
      ] as const;
    }),
  ]);
  for (const page of pages) {
    for (const href of helpLinks(page)) {
      const [path = '', id] = href.split('#');
      const ids = places.get(path);
      if (path.startsWith(`${HELP_PATH}/`) && !ids) {
        throw new Error(`${page.name}.md: ${href} is no help page`);
      }
      if (id && ids && !ids.has(id)) {
        throw new Error(`${page.name}.md: ${href} leads to nothing on that page`);
      }
    }
  }
}

function readAll(): readonly HelpPage[] {
  const folder = contentDirectory('help');
  const pages = HELP_NAMES.map((name) =>
    parseHelpPage(name, readFileSync(join(folder, `${name}.md`), 'utf8')),
  );
  const open = (parts: Inline[]) =>
    parts.map((part) =>
      part.kind === 'link' && NOT_THERE_YET[part.href]
        ? { ...part, href: NOT_THERE_YET[part.href]?.until ?? part.href }
        : part,
    );
  return pages.map((page) => ({
    ...page,
    sections: page.sections.map((section) => ({
      ...section,
      blocks: section.blocks.map((block) => eachLine(block, open)),
    })),
  }));
}

let read: readonly HelpPage[] | undefined;

/** Every page, in the order `/help` lists them; read once, but in development on each request. */
export function helpPages(): readonly HelpPage[] {
  if (process.env.NODE_ENV !== 'production') return readAll();
  read ??= readAll();
  return read;
}

export const helpPage = (name: string): HelpPage | undefined =>
  helpPages().find((page) => page.name === name);

const count = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'}`;
const minutes = (seconds: number): string => count(seconds / 60, 'minute');
const hours = (seconds: number): string => count(seconds / 3600, 'hour');
const days = (seconds: number): string => count(seconds / 86_400, 'day');

/** Minutes of play as a sentence says them: "2 hours", "90 minutes". */
const playtime = (min: number): string =>
  min % 60 === 0 ? count(min / 60, 'hour') : count(min, 'minute');

/** One value for all games. A page that names it once would be wrong if they differed. */
function same(what: string, values: readonly number[]): number {
  const [first = 0] = values;
  if (values.some((value) => value !== first)) {
    throw new Error(`the games have different ${what}: content/help has to name each of them`);
  }
  return first;
}

/** The slot in a page's text where the table of every game's requirements stands. */
export const REQUIREMENTS_SLOT = 'games.requirements';

/** What the slots of the help pages say, by name. */
export function helpValues(terms: Readonly<Terms> = agreedTerms): ReadonlyMap<string, string> {
  const window = same(
    'refund windows',
    terms.games.map((game) => game.refund_window_days),
  );
  const play = same(
    'playtime limits',
    terms.games.map((game) => game.refund_max_play_minutes),
  );
  const { email_code: session } = SESSION_POLICIES;
  return new Map([
    ['download.link', count(DOWNLOAD_URL_MINUTES, 'minute')],
    ['download.times', count(DOWNLOADS_PER_LICENCE.limit, 'time')],
    ['download.window', hours(DOWNLOADS_PER_LICENCE.windowSeconds)],
    ['kept.years', count(GAME_KEPT.years, 'year')],
    ['kept.notice', count(GAME_KEPT.noticeDays, 'day')],
    ['activation.letters', count(USER_CODE_LENGTH, 'letter')],
    ['activation.minutes', minutes(DEVICE_CODE_SECONDS)],
    ['offline.days', count(LICENCE_TOKEN_DAYS, 'day')],
    ['offline.renewal', count(LICENCE_REFRESH_AFTER_HOURS, 'hour')],
    ['devices.max', count(MAX_ACTIVE_DEVICES, 'device')],
    ['refund.days', count(window, 'day')],
    ['refund.play', playtime(play)],
    ['refund.after', playtime(REFUND_RULES.playAfterAskingMinutes)],
    ['refund.synced', count(REFUND_RULES.syncedWithinHours, 'hour')],
    ['refund.missing', count(REFUND_RULES.reviewAfterHours, 'hour')],
    ['refund.open', count(REFUND_RULES.openDays, 'day')],
    ['refund.review', count(REFUND_REVIEW_DAYS, 'day')],
    ['refund.person', count(REFUND_PERSON_DAYS, 'day')],
    ['refund.bank', `${REFUND_BANK_DAYS.from} to ${REFUND_BANK_DAYS.to} days`],
    ['withdrawal.days', count(WITHDRAWAL_DAYS, 'day')],
    ['crash.days', count(RETENTION_DAYS.crashReports, 'day')],
    ['checkout.minutes', count(CHECKOUT_MINUTES, 'minute')],
    ['buyer.age', String(BUYER_MIN_AGE)],
    [
      'price.tax',
      PRICE_TAX_BEHAVIOR === 'inclusive'
        ? 'Sales tax or VAT is part of the price.'
        : 'Sales tax or VAT is added at checkout, depending on where you are.',
    ],
    ['notify.link', hours(CONFIRM_LINK_SECONDS)],
    ['signin.minutes', minutes(SIGN_IN_CODE_SECONDS)],
    ['signin.tries', `${SIGN_IN_CODE_TRIES} wrong tries`],
    ['signin.days', days(session.absoluteSeconds)],
    ['signin.idle', days(session.idleSeconds)],
    ['code.discount', formatShare(terms.code_discount_bps)],
    ['creator.share', formatShare(terms.creator_bps)],
    ['boost.sales', String(terms.boost_sales)],
    ['boost.share', formatShare(terms.boost_creator_bps)],
    ['referral.share', formatShare(terms.referral_bps)],
    ['payout.first', formatMoney(BigInt(terms.first_payout_min_cents))],
    ['payout.first_age', count(terms.first_payout_min_age_days, 'day')],
    ['payout.first_buyers', `${terms.first_payout_min_buyers} different buyers`],
    ['payout.minimum', formatMoney(BigInt(terms.payout_min_cents))],
    ['support.answer', count(SUPPORT_DAYS.answer, 'day')],
    ['support.complaint', count(SUPPORT_DAYS.complaint, 'day')],
    ['licence.days', count(NOTICE_DAYS.licence, 'day')],
    ['licence.answer', count(NOTICE_DAYS.objection, 'day')],
  ]);
}

/** What stands in a slot. Throws for a name that no setting fills. */
export function helpValue(values: ReadonlyMap<string, string>, name: string): string {
  const value = values.get(name);
  if (value === undefined) throw new Error(`no slot of the help pages is called ${name}`);
  return value;
}

/** What a block says in plain words, one piece a line: a search looks through this. */
export function plainLines(block: Block, values: ReadonlyMap<string, string>): string[] {
  const lines: string[] = [];
  eachLine(block, (parts) => {
    lines.push(
      parts
        .map((part) => {
          if (part.kind !== 'slot') return part.text;
          // The table is each game's own, and a search finds its section by other words.
          if (part.name === REQUIREMENTS_SLOT) return values.get(part.name) ?? '';
          return helpValue(values, part.name);
        })
        .join(''),
    );
    return parts;
  });
  return lines.filter((line) => line !== '');
}

/**
 * Checked when the server starts: every page is there and reads, every link into our texts leads
 * somewhere, and every slot has a value.
 */
export function checkHelpPages(pages: readonly HelpPage[] = helpPages()): void {
  checkLinks(pages);
  const values = helpValues();
  for (const slot of pages.flatMap((page) => page.slots)) {
    if (slot !== REQUIREMENTS_SLOT) helpValue(values, slot);
  }
}
